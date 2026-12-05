const {
    SlashCommandBuilder, EmbedBuilder, ActionRowBuilder,
    ButtonBuilder, ButtonStyle, ModalBuilder,
    TextInputBuilder, TextInputStyle, StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder
} = require('discord.js');
const axios = require('axios');
const { QotdSchedule, PaySession, StaffRobloxUsername, PayFollowUp, AwarenessSchedule, Alliance } = require('../db');

// ── Constants ──
const PR_MEMBER_ROLE_ID     = '1417981534421520515';
const PR_LEADERSHIP_ROLE_ID = '1449021407282593937';
const REVIEW_LOG_CHANNEL_ID = '1560760489070432256';
const OVERSEER_USER_ID      = '576954029016481802';
const LEADERSHIP_ROLE_ID    = '1449021407282593937';
const ALLIANCE_GUILD_ID     = '1385081586285940796';

const BASE_PAY = {
    leadership: 85,
    member: 50
};

const DEDUCTION_QOTD_MISSED  = 5;
const DEDUCTION_QUOTA_MISSED = 10;

// ── Pay session (kept in memory and saved to MongoDB so restarts don't wipe it) ──
// paySession = { memberId: { base, deductions: [{label, amount}], finalPay, isLOA, overrideBy, overrideReason, role, robloxUsername } }
let paySession = null;
let paySessionInitiator = null;

// Pending Roblox username DM requests: Map<userId, { reviewChannelId, reviewMessageId }>
const pendingRobloxRequests = new Map();

let sessionLoaded = false;

// Load the saved session from MongoDB the first time it's needed after a restart
async function loadSession() {
    if (sessionLoaded) return;
    sessionLoaded = true;
    const doc = await PaySession.findOne({ key: 'current' }).lean().catch(() => null);
    if (!doc) return;
    paySession = doc.records && Object.keys(doc.records).length ? doc.records : null;
    paySessionInitiator = doc.initiator || null;
    pendingRobloxRequests.clear();
    for (const [userId, req] of Object.entries(doc.pending || {})) pendingRobloxRequests.set(userId, req);
    if (paySession) console.log(`[pay] Restored pay session (${Object.keys(paySession).length} members, ${pendingRobloxRequests.size} pending username request(s))`);
}

// Save the current session to MongoDB (or delete it once the session is cleared)
async function saveSession() {
    if (!paySession) {
        await PaySession.deleteOne({ key: 'current' }).catch(() => {});
        return;
    }
    await PaySession.findOneAndUpdate(
        { key: 'current' },
        {
            initiator: paySessionInitiator,
            records: paySession,
            pending: Object.fromEntries(pendingRobloxRequests),
            updatedAt: new Date()
        },
        { upsert: true }
    ).catch(err => console.error('[pay] Failed to save pay session:', err));
}

// Roblox usernames: 3–20 characters, letters/numbers/one underscore style
function isValidRobloxUsername(name) {
    return /^[A-Za-z0-9_]{3,20}$/.test(name);
}

const KAVIA_ROBLOX_GROUP_ID = 13827902;
const KAVIA_GROUP_LINK = 'https://www.roblox.com/communities/13827902/Kavi-Cafe';

// Is this Roblox user in the Kavià Café group? true / false / null (couldn't check)
async function checkKaviaGroup(robloxUserId) {
    try {
        const res = await axios.get(`https://groups.roblox.com/v1/users/${robloxUserId}/groups/roles`, { timeout: 8000 });
        return (res.data?.data || []).some(g => g.group?.id === KAVIA_ROBLOX_GROUP_ID);
    } catch {
        return null;
    }
}

// Look up a Roblox username and check Kavià group membership.
// Returns { status: 'ok' | 'not_found' | 'not_in_group' | 'unverified', name, userId }
async function lookupRobloxUser(username) {
    let user;
    try {
        const res = await axios.post('https://users.roblox.com/v1/usernames/users',
            { usernames: [username], excludeBannedUsers: true }, { timeout: 8000 });
        user = res.data?.data?.[0];
    } catch {
        return { status: 'unverified', name: username, userId: null }; // Roblox API down — don't block payment
    }
    if (!user) return { status: 'not_found', name: username, userId: null };

    const inGroup = await checkKaviaGroup(user.id);
    if (inGroup === null) return { status: 'unverified', name: user.name, userId: user.id };
    return { status: inGroup ? 'ok' : 'not_in_group', name: user.name, userId: user.id };
}

// What to tell the member when their username can't be accepted
function lookupProblemMessage(result) {
    if (result.status === 'not_found') {
        return `❌ I couldn't find a Roblox account called **${result.name}**. Make sure it's your **username** (not your display name) and try again.`;
    }
    return `❌ **${result.name}** isn't in the **Kavià Café** Roblox group, so we can't pay that account.\n` +
        `Please join here: ${KAVIA_GROUP_LINK}\nThen enter your username again.`;
}

// Button the member presses in their DM to enter their username (works even after a bot restart)
function buildRobloxEntryRow(userId, disabledLabel = null) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`pay_roblox_enter_${userId}`)
            .setLabel(disabledLabel || '🎮 Enter Roblox Username')
            .setStyle(disabledLabel ? ButtonStyle.Success : ButtonStyle.Primary)
            .setDisabled(!!disabledLabel)
    );
}

// DM a member asking for their Roblox username, and remember which review card to update.
// Returns true if the DM was delivered.
async function sendRobloxRequest(client, userId, reviewChannelId, reviewMessageId) {
    try {
        const user = await client.users.fetch(userId);
        await user.send({
            embeds: [new EmbedBuilder()
                .setTitle('🎮 Roblox Username Needed')
                .setDescription(
                    `Hey <@${userId}>! 👋\n\n` +
                    `PR Leadership is processing your monthly pay and needs your **Roblox username** so payment can be sent to the right account.\n\n` +
                    `Press **🎮 Enter Roblox Username** below and type it in. There's no time limit.\n` +
                    `*(You can also just reply to this DM with your username.)*\n\n` +
                    `⚠️ You must be in the **Kavià Café** Roblox group to be paid — join here if you aren't: ${KAVIA_GROUP_LINK}\n\n` +
                    `You'll only need to do this once — we'll remember it for future months.\n\n` +
                    `*Example:* \`Connor_iRBLX\``
                )
                .setColor(0x9B59B6)
                .setFooter({ text: 'Kavià Café — Public Relations Department' })
                .setTimestamp()],
            components: [buildRobloxEntryRow(userId)]
        });
        pendingRobloxRequests.set(userId, { reviewChannelId, reviewMessageId });
        return true;
    } catch {
        return false;
    }
}

// Save a member's Roblox username (this month + remembered for future months) and update their review card
async function saveRobloxUsername(userId, robloxUsername, client, robloxUserId = null, inGroup = null) {
    paySession[userId].robloxUsername = robloxUsername;
    paySession[userId].robloxUserId = robloxUserId;
    paySession[userId].robloxInGroup = inGroup;
    const request = pendingRobloxRequests.get(userId);
    pendingRobloxRequests.delete(userId);
    await saveSession();
    await StaffRobloxUsername.findOneAndUpdate(
        { userId },
        { robloxUsername, robloxUserId, updatedAt: new Date() },
        { upsert: true }
    ).catch(err => console.error('[pay] Failed to remember Roblox username:', err));

    if (!request) return;
    try {
        const reviewChannel = await client.channels.fetch(request.reviewChannelId).catch(() => null);
        if (!reviewChannel) return;
        const reviewMessage = await reviewChannel.messages.fetch(request.reviewMessageId).catch(() => null);
        if (!reviewMessage) return;
        const records = Object.values(paySession);
        const idx = records.findIndex(r => r.userId === userId);
        await reviewMessage.edit({
            embeds: [buildReviewEmbed(paySession[userId], idx, records.length)],
            components: [buildReviewButtons(userId, robloxUsername)]
        });
    } catch (err) {
        console.error('Failed to update review embed with Roblox username:', err);
    }
}

const GROUP_WAIT_MS = 14 * 24 * 60 * 60 * 1000; // Roblox needs 14 days in the group before a payout
const FOLLOWUP_CHECK_MS = 15 * 60 * 1000;

// Is the bot waiting on a Roblox username from this member (this month's review, or a re-request)?
async function isAwaitingUsername(userId) {
    if (pendingRobloxRequests.has(userId) && paySession?.[userId]) return true;
    return !!(await PayFollowUp.exists({ kind: 'username', memberId: userId, done: false }).catch(() => null));
}

// Check and save a Roblox username a member sent (from the DM form or a typed reply).
// Returns { ok: true, name } or { ok: false, text } with what to tell the member.
async function acceptRobloxUsername(userId, raw, client) {
    await loadSession();
    const inSession = !!paySession?.[userId];
    const followUps = await PayFollowUp.find({ kind: 'username', memberId: userId, done: false }).catch(() => []);
    if (!inSession && !followUps.length) {
        return { ok: false, text: '❌ This request is no longer active. Please message PR Leadership with your Roblox username.' };
    }

    const name = raw.trim().replace(/^@/, '');
    if (!isValidRobloxUsername(name)) {
        return { ok: false, text: '❌ That doesn\'t look like a Roblox username. Usernames are 3–20 letters, numbers or underscores, with no spaces.' };
    }

    const result = await lookupRobloxUser(name);
    if (result.status === 'not_found' || result.status === 'not_in_group') {
        return { ok: false, text: lookupProblemMessage(result) };
    }
    const inGroup = result.status === 'ok' ? true : null;

    if (inSession) {
        await saveRobloxUsername(userId, result.name, client, result.userId, inGroup);
    } else {
        await StaffRobloxUsername.findOneAndUpdate(
            { userId },
            { robloxUsername: result.name, robloxUserId: result.userId, updatedAt: new Date() },
            { upsert: true }
        ).catch(err => console.error('[pay] Failed to remember Roblox username:', err));
    }

    // Tell whoever re-requested it
    for (const f of followUps) {
        try {
            const requester = await client.users.fetch(f.requesterId);
            const held = f.amount !== null && f.amount !== undefined;
            await requester.send({
                embeds: [new EmbedBuilder()
                    .setTitle(held ? '💸 Ready to Pay — Username Received' : '🎮 Roblox Username Received')
                    .setDescription(
                        `<@${userId}> sent their Roblox username: \`${result.name}\`\n${groupStatusText({ robloxUsername: result.name, robloxInGroup: inGroup })}` +
                        (held ? `\n\nTheir payment of **${f.amount} R$** was on hold. Press **✅ Mark as Paid** once you've paid them — they'll get a DM.` : '')
                    )
                    .setColor(0x2ECC71)
                    .setFooter({ text: 'Kavià Café — Pay System' })
                    .setTimestamp()],
                components: held ? [new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`pay_followup_paid_${f._id}`)
                        .setLabel('✅ Mark as Paid')
                        .setStyle(ButtonStyle.Success)
                )] : []
            });
        } catch (err) {
            console.error('[pay] Could not DM requester about username:', err.message);
        }
        f.done = true;
        await f.save().catch(() => {});
    }

    return { ok: true, name: result.name, inGroup };
}

// Dropdowns on the Finalize summary: pick members who need a 2-week wait, or a username re-request.
// Option value is "userId|amount" so these keep working even after the pay session is cleared.
function buildFollowUpRows(records) {
    const options = records.slice(0, 25).map(r => ({
        label: (r.displayName || r.tag || r.userId).slice(0, 100),
        value: `${r.userId}|${r.finalPay}`,
        description: `${r.finalPay} R$ • ${r.robloxUsername || 'no username'}`.slice(0, 100)
    }));
    if (!options.length) return [];
    return [
        new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
                .setCustomId('pay_wait_select')
                .setPlaceholder('⏳ Not in group long enough — remind me in 2 weeks')
                .setMinValues(1)
                .setMaxValues(options.length)
                .addOptions(options)
        ),
        new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
                .setCustomId('pay_rerequest_select')
                .setPlaceholder('🎮 Request Roblox username again')
                .setMinValues(1)
                .setMaxValues(options.length)
                .addOptions(options)
        )
    ];
}

// Re-draw a member's pay card in the review channel (safe if the card is gone)
async function updateReviewCard(client, userId) {
    if (!paySession?.[userId]) return;
    const card = await findReviewCard(client, userId);
    if (!card) return;
    const records = Object.values(paySession);
    const idx = records.findIndex(r => r.userId === userId);
    await card.edit({
        embeds: [buildReviewEmbed(paySession[userId], idx, records.length)],
        components: [buildReviewButtons(userId, paySession[userId].robloxUsername)]
    }).catch(err => console.error('[pay] Could not update review card:', err.message));
}

// ── Pay summary layout ──
// Sections: a copy-paste payout list, anything that needs attention, then one short block per member.
function groupBadge(r) {
    if (r.robloxInGroup === true) return '✅ in group';
    if (r.robloxInGroup === false) return '❌ NOT in group';
    return '⚠️ group not checked';
}

function canBePaid(r) {
    return !!r.robloxUsername && r.robloxInGroup !== false;
}

function buildPaySummarySections(records) {
    const sections = [];

    const payable = records.filter(r => canBePaid(r) && r.finalPay > 0);
    if (payable.length) {
        const width = Math.max(...payable.map(r => r.robloxUsername.length));
        const total = payable.reduce((n, r) => n + r.finalPay, 0);
        sections.push(
            `**💸 Payout list** — ${payable.length} member(s), **${total} R$** total\n` +
            '```\n' + payable.map(r => `${r.robloxUsername.padEnd(width)}  ${String(r.finalPay).padStart(4)} R$`).join('\n') + '\n```'
        );
    }

    const attention = records.filter(r => !canBePaid(r)).map(r => !r.robloxUsername
        ? `• **${r.displayName}** — ${r.finalPay} R$ — 🎮 no Roblox username yet`
        : `• **${r.displayName}** — ${r.finalPay} R$ — \`${r.robloxUsername}\` ❌ not in the Kavià group`);
    if (attention.length) {
        sections.push(`**⚠️ Needs attention** — not in the payout list, won't be told they're paid\n${attention.join('\n')}`);
    }

    sections.push('**👥 Details**');
    for (const r of records) {
        const lines = [`**${r.displayName}** · ${r.role} — **${r.finalPay} R$**`];
        lines.push(r.robloxUsername ? `🎮 \`${r.robloxUsername}\` · ${groupBadge(r)}` : '🎮 *no username*');
        if (r.isLOA) lines.push('🏖️ LOA — 0 pay');
        else if (r.overrideBy) lines.push(`📝 ${r.overrideReason} *(by ${r.overrideBy})*`);
        sections.push(lines.join('\n'));
    }
    return sections;
}

// Send the summary, splitting into extra messages if it's too long for one embed.
// Fields, footer and buttons go on the last message.
async function sendPaySummary(target, { title, color, sections, fields, footer, components }) {
    const chunks = [];
    let current = '';
    for (const sec of sections) {
        const next = current ? `${current}\n\n${sec}` : sec;
        if (next.length > 3800 && current) { chunks.push(current); current = sec; }
        else current = next;
    }
    if (current) chunks.push(current);

    for (let i = 0; i < chunks.length; i++) {
        const last = i === chunks.length - 1;
        const embed = new EmbedBuilder()
            .setTitle(i === 0 ? title : `${title} (cont.)`)
            .setDescription(chunks[i].slice(0, 4096))
            .setColor(color);
        if (last) {
            if (fields?.length) embed.addFields(fields);
            embed.setFooter({ text: footer }).setTimestamp();
        }
        await target.send({ embeds: [embed], components: last ? (components || []) : [] });
    }
}

// Find a member's review card in the review channel (so a re-request can still update it)
async function findReviewCard(client, userId) {
    const channel = await client.channels.fetch(REVIEW_LOG_CHANNEL_ID).catch(() => null);
    if (!channel) return null;
    const messages = await channel.messages.fetch({ limit: 100 }).catch(() => null);
    return messages?.find(m =>
        m.author.id === client.user.id &&
        m.components?.[0]?.components?.some(c => c.customId === `pay_override_${userId}`)
    ) || null;
}

// Send any 2-week reminders that are due (runs every 15 minutes and on startup)
async function runFollowUps(client) {
    const due = await PayFollowUp.find({ kind: 'group_wait', done: false, dueAt: { $lte: new Date() } }).catch(() => []);
    for (const f of due) {
        const saved = await StaffRobloxUsername.findOne({ userId: f.memberId }).lean().catch(() => null);
        let usernameLine = '🎮 *(no Roblox username saved)*';
        if (saved) {
            let inGroup;
            if (saved.robloxUserId) inGroup = await checkKaviaGroup(saved.robloxUserId);
            else {
                const r = await lookupRobloxUser(saved.robloxUsername);
                inGroup = r.status === 'ok' ? true : r.status === 'not_in_group' ? false : null;
            }
            usernameLine = `🎮 **${saved.robloxUsername}** — ${groupStatusText({ robloxUsername: saved.robloxUsername, robloxInGroup: inGroup })}`;
        }

        const payload = {
            content: `<@${f.requesterId}>`,
            embeds: [new EmbedBuilder()
                .setTitle('⏰ Pay Reminder — 2 Weeks Are Up')
                .setDescription(
                    `It's been 2 weeks since you marked <@${f.memberId}> as **not in the group long enough**.\n` +
                    `They should now be eligible for a group payout.\n\n` +
                    `💵 Amount: **${f.amount ?? '?'} R$**\n${usernameLine}\n\n` +
                    `Press **✅ Mark as Paid** once you've paid them — they'll get a DM.`
                )
                .setColor(0xF1C40F)
                .setFooter({ text: 'Kavià Café — Pay System' })
                .setTimestamp()],
            components: [new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`pay_followup_paid_${f._id}`)
                    .setLabel('✅ Mark as Paid')
                    .setStyle(ButtonStyle.Success)
            )]
        };

        // DM the person who set the reminder; if their DMs are closed, post in the review channel instead
        let delivered = false;
        try {
            const requester = await client.users.fetch(f.requesterId);
            await requester.send({ ...payload, content: undefined });
            delivered = true;
        } catch { /* fall through */ }
        if (!delivered) {
            const channel = await client.channels.fetch(REVIEW_LOG_CHANNEL_ID).catch(() => null);
            if (channel) await channel.send({ ...payload, allowedMentions: { users: [f.requesterId] } }).catch(() => {});
        }

        f.done = true;
        await f.save().catch(() => {});
        console.log(`[pay] Sent 2-week pay reminder for ${f.memberId} to ${f.requesterId}`);
    }
}

function usernameSavedEmbed(robloxUsername, inGroup = null) {
    const groupLine = inGroup === true
        ? '\n\n✅ Verified: you\'re in the **Kavià Café** Roblox group.'
        : '\n\n⚠️ Roblox was unavailable, so your group membership couldn\'t be checked yet — leadership will confirm it before paying.';
    return new EmbedBuilder()
        .setTitle('✅ Roblox Username Saved!')
        .setDescription(`Got it! Your Roblox username **${robloxUsername}** has been saved for this month's payment. 💜${groupLine}`)
        .setColor(0x2ECC71)
        .setFooter({ text: 'Kavià Café — Public Relations Department' })
        .setTimestamp();
}

// ── QOTD miss counter: scans last 4 weeks of QotdSchedule for a userId ──
async function countMissedQotd(userId) {
    const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    // Get last 4 schedules (roughly one month)
    const schedules = await QotdSchedule.find({}).sort({ createdAt: -1 }).limit(4).catch(() => []);
    let missed = 0;
    for (const sched of schedules) {
        // Did this user have a claimed day this week?
        const claimed = DAYS.find(d => sched.days?.[d]?.userId === userId);
        if (claimed && !sched.days[claimed].completed) {
            missed++; // Claimed but didn't post = missed
        }
        // If they had a day and completed it → fine; if they had no day → not their week to post
    }
    return missed;
}

// ── Count team channel messages this month from weeklyStats ──
function getMemberMessageCount(userId) {
    try {
        const { stats } = require('../utils/weeklyStats');
        // weeklyStats tracks current week; combine current + last week as rough monthly proxy
        const cur = stats._getCurrentRaw?.()?.memberMessages?.[userId] || 0;
        const last = stats._getLastRaw?.()?.memberMessages?.[userId] || 0;
        return cur + last;
    } catch {
        return 0;
    }
}

// ── Quota counts for the month that just ended (awareness claims + alliances made) ──
// The pay card shows these so nobody gets a quota deduction for work the bot didn't see.
function previousMonth(now = new Date()) {
    // Month boundaries in New York time
    const ny = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
    const y = ny.getMonth() === 0 ? ny.getFullYear() - 1 : ny.getFullYear();
    const m = ny.getMonth() === 0 ? 11 : ny.getMonth() - 1; // 0-based
    const start = new Date(Date.UTC(y, m, 1, 5));      // ~midnight New York
    const end = new Date(Date.UTC(y, m + 1, 1, 5));
    return {
        key: `${y}-${String(m + 1).padStart(2, '0')}`,   // same format /awareness uses
        name: new Date(Date.UTC(y, m, 15)).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
        start, end
    };
}

async function loadQuotaData(client, guild) {
    const period = previousMonth();

    // Awareness: who claimed / posted in that month's schedule
    const awareness = await AwarenessSchedule.findOne({ monthKey: period.key }).lean().catch(() => null);
    const awarenessByUser = {};
    for (const e of awareness?.entries || []) {
        const a = awarenessByUser[e.userId] ||= { claimed: 0, posted: 0 };
        a.claimed++;
        if (e.completed) a.posted++;
    }

    // Alliances added in that month, credited to whoever ran /alliance-add
    const alliancesByUser = {};
    const credited = new Set();
    const added = await Alliance.find({ addedAt: { $gte: period.start, $lt: period.end } }).lean().catch(() => []);
    for (const a of added) {
        if (!a.addedBy) continue;
        (alliancesByUser[a.addedBy] ||= []).push(a.groupName);
        credited.add(a.groupName);
    }

    // Alliances added before the bot saved "added by": read it from the #alliance-add log messages
    const unknown = added.filter(a => !a.addedBy).map(a => a.groupName);
    if (unknown.length) {
        const logChannel = guild.channels.cache.find(ch => ch.name === 'alliance-add');
        const messages = logChannel ? await logChannel.messages.fetch({ limit: 100 }).catch(() => null) : null;
        const tagToId = new Map(guild.members.cache.map(m => [m.user.tag, m.id]));
        for (const msg of messages?.values() || []) {
            const embed = msg.embeds[0];
            const title = embed?.title || '';
            if (!title.startsWith('✨ New Alliance Added: ')) continue;
            const name = title.replace('✨ New Alliance Added: ', '');
            if (!unknown.includes(name) || credited.has(name)) continue;
            const tag = embed.fields?.find(f => f.name === 'Added By')?.value;
            const id = tagToId.get(tag);
            if (!id) continue;
            (alliancesByUser[id] ||= []).push(name);
            credited.add(name);
        }
    }

    return { period, awarenessByUser, alliancesByUser };
}

let quotaData = null;

// ── Build per-member pay record ──
async function buildMemberRecord(member, guild) {
    const isLeadership = member.roles.cache.has(PR_LEADERSHIP_ROLE_ID);
    const base = isLeadership ? BASE_PAY.leadership : BASE_PAY.member;
    const role = isLeadership ? 'PR Leadership' : 'PR Member';

    const deductions = [];

    // QOTD misses
    const qotdMissed = await countMissedQotd(member.id);
    if (qotdMissed > 0) {
        deductions.push({
            label: `Missed QOTD (${qotdMissed} week${qotdMissed > 1 ? 's' : ''})`,
            amount: qotdMissed * DEDUCTION_QOTD_MISSED
        });
    }

    // Monthly quota (topost/checkin) — tracked by weeklyStats sendsomeMessages/sendallMessages
    // We can't easily per-member quota track without more infra, so mark as N/A unless staff manually notes
    // Placeholder: quota miss must be set manually via override for now
    // (Enhancement: if you later add per-member topost tracking, hook it here)

    const totalDeductions = deductions.reduce((s, d) => s + d.amount, 0);
    const finalPay = Math.max(0, base - totalDeductions);
    const msgCount = getMemberMessageCount(member.id);

    // Use the username they gave in a previous month, if any, and re-check they're still in the group
    const saved = await StaffRobloxUsername.findOne({ userId: member.id }).lean().catch(() => null);
    let robloxUserId = saved?.robloxUserId || null;
    let robloxInGroup = null;
    if (saved) {
        if (robloxUserId) {
            robloxInGroup = await checkKaviaGroup(robloxUserId);
        } else {
            const result = await lookupRobloxUser(saved.robloxUsername);
            robloxUserId = result.userId;
            robloxInGroup = result.status === 'ok' ? true : result.status === 'not_in_group' ? false : null;
            if (robloxUserId) {
                await StaffRobloxUsername.updateOne({ userId: member.id }, { robloxUserId }).catch(() => {});
            }
        }
    }

    return {
        userId: member.id,
        displayName: member.displayName,
        tag: member.user.tag,
        role,
        base,
        deductions,
        finalPay,
        isLOA: false,
        overrideBy: null,
        overrideReason: null,
        msgCount,
        robloxUsername: saved?.robloxUsername || null,
        robloxUserId,
        robloxInGroup,
        quota: quotaData ? {
            month: quotaData.period.name,
            awarenessClaimed: quotaData.awarenessByUser[member.id]?.claimed || 0,
            awarenessPosted: quotaData.awarenessByUser[member.id]?.posted || 0,
            alliances: quotaData.alliancesByUser[member.id] || []
        } : null
    };
}

// "✅ In Kavià group" / "❌ NOT in Kavià group" / "⚠️ group not checked" for a record with a username
function groupStatusText(record) {
    if (!record.robloxUsername) return '';
    if (record.robloxInGroup === true) return '✅ In Kavià group';
    if (record.robloxInGroup === false) return '❌ NOT in Kavià group';
    return '⚠️ Group not checked (Roblox unavailable)';
}

// ── Build review embed for one member ──
function buildReviewEmbed(record, index, total) {
    const deductionLines = record.deductions.length
        ? record.deductions.map(d => `• ${d.label}: **−${d.amount} R$**`).join('\n')
        : '• None';

    const payDisplay = record.isLOA
        ? '**0 R$** *(LOA — payment withheld)*'
        : record.overrideBy
        ? `**${record.finalPay} R$** *(manually adjusted by ${record.overrideBy})*`
        : `**${record.finalPay} R$**`;

    const embed = new EmbedBuilder()
        .setTitle(`💰 Pay Review — ${record.displayName}`)
        .setColor(record.isLOA ? 0x888888 : record.overrideBy ? 0xFF9900 : 0x9B59B6)
        .addFields(
            { name: '👤 Member', value: `<@${record.userId}> (${record.tag})`, inline: true },
            { name: '🏷️ Role', value: record.role, inline: true },
            { name: '💵 Base Pay', value: `${record.base} R$`, inline: true },
            { name: '📉 Deductions', value: deductionLines, inline: false },
            { name: '💬 Messages in Hub (this month)', value: `${record.msgCount}`, inline: true },
            ...(record.quota ? [{
                name: `📊 Quota — ${record.quota.month}`,
                value:
                    `📅 Awareness: **${record.quota.awarenessClaimed}** claimed, **${record.quota.awarenessPosted}** posted\n` +
                    `🤝 Alliances made: **${record.quota.alliances.length}**` +
                    (record.quota.alliances.length ? ` (${record.quota.alliances.join(', ')})`.slice(0, 900) : ''),
                inline: false
            }] : []),
            { name: '✅ Final Pay', value: payDisplay, inline: false }
        )
        .setFooter({ text: `Member ${index + 1} of ${total} • React buttons below to adjust` })
        .setTimestamp();

    if (record.overrideReason) {
        embed.addFields({ name: '📝 Override Reason', value: record.overrideReason, inline: false });
    }

    embed.addFields({
        name: '🎮 Roblox Username',
        value: record.robloxUsername ? `${record.robloxUsername}\n${groupStatusText(record)}` : '*(not yet provided)*',
        inline: true
    });

    return embed;
}

// ── Build buttons for a review embed ──
function buildReviewButtons(userId, robloxUsername = null) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`pay_override_${userId}`)
            .setLabel('✏️ Override Pay')
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(`pay_loa_${userId}`)
            .setLabel('🏖️ Set LOA (0 Pay)')
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setCustomId(`pay_deduction_${userId}`)
            .setLabel('➕ Add Deduction')
            .setStyle(ButtonStyle.Secondary),
        robloxUsernameButton(userId, robloxUsername)
    );
}

// Username button shows where things stand:
//   saved username → green "Re-request Username"
//   DM already sent, no answer yet → grey "Awaiting Username (Resend DM)"
//   not asked yet → blue "Request Roblox Username"
function robloxUsernameButton(userId, robloxUsername) {
    const btn = new ButtonBuilder().setCustomId(`pay_roblox_${userId}`);
    if (robloxUsername) return btn.setLabel('🎮 Re-request Username').setStyle(ButtonStyle.Success);
    if (pendingRobloxRequests.has(userId)) return btn.setLabel('⏳ Awaiting Username (Resend DM)').setStyle(ButtonStyle.Secondary);
    return btn.setLabel('🎮 Request Roblox Username').setStyle(ButtonStyle.Primary);
}

// ── Build finalize button row ──
function buildFinalizeRow() {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('pay_finalize')
            .setLabel('✅ Finalize & Send DMs')
            .setStyle(ButtonStyle.Success)
    );
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('pay-calculate')
        .setDescription('Calculate monthly pay for all PR team members and post for review'),

    async execute(interaction, client) {
        await interaction.deferReply({ ephemeral: true });

        const guild = await client.guilds.fetch(ALLIANCE_GUILD_ID).catch(() => null);
        if (!guild) return interaction.editReply('❌ Could not fetch alliance guild.');

        await guild.members.fetch();

        const prMembers = guild.members.cache.filter(m =>
            !m.user.bot &&
            (m.roles.cache.has(PR_MEMBER_ROLE_ID) || m.roles.cache.has(PR_LEADERSHIP_ROLE_ID))
        );

        if (!prMembers.size) {
            return interaction.editReply('❌ No PR members or leadership found in the guild.');
        }

        await interaction.editReply(`⏳ Calculating pay for **${prMembers.size}** PR team member(s)... This may take a moment.`);

        // Build all records
        paySession = {};
        paySessionInitiator = interaction.user.tag;

        quotaData = await loadQuotaData(client, guild);
        for (const [, member] of prMembers) {
            const record = await buildMemberRecord(member, guild);
            paySession[member.id] = record;
        }
        pendingRobloxRequests.clear();
        sessionLoaded = true;
        await saveSession();

        const records = Object.values(paySession);
        const reviewChannel = await client.channels.fetch(REVIEW_LOG_CHANNEL_ID).catch(() => null);
        if (!reviewChannel) return interaction.editReply('❌ Review channel not found.');

        // Post header
        await reviewChannel.send({
            embeds: [new EmbedBuilder()
                .setTitle('💰 Monthly Pay Review — Kavià PR Team')
                .setDescription(
                    `Pay has been calculated for **${records.length}** member(s).\n\n` +
                    `<@&${LEADERSHIP_ROLE_ID}> — please review each member's pay below.\n\n` +
                    `• Use **✏️ Override Pay** to manually set a different amount\n` +
                    `• Use **🏖️ Set LOA (0 Pay)** if a member was on LOA for more than 2 weeks\n` +
                    `• Use **➕ Add Deduction** to add a missed quota or other deduction\n` +
                    `• Once all members are reviewed, click **✅ Finalize & Send DMs**`
                )
                .setColor(0x9B59B6)
                .addFields(
                    { name: '👑 Base Pay — PR Leadership', value: `${BASE_PAY.leadership} R$`, inline: true },
                    { name: '👥 Base Pay — PR Member', value: `${BASE_PAY.member} R$`, inline: true }
                )
                .setFooter({ text: `Initiated by ${interaction.user.tag}` })
                .setTimestamp()],
            allowedMentions: { roles: [LEADERSHIP_ROLE_ID] }
        });

        // Post each member embed, and automatically DM anyone without a saved Roblox username
        let autoAsked = 0;
        const couldNotDm = [];
        for (let i = 0; i < records.length; i++) {
            const record = records[i];
            const reviewMsg = await reviewChannel.send({
                embeds: [buildReviewEmbed(record, i, records.length)],
                components: [buildReviewButtons(record.userId, record.robloxUsername)]
            });
            // Ask anyone with no username, or whose saved account isn't in the Kavià group
            if (!record.robloxUsername || record.robloxInGroup === false) {
                const sent = await sendRobloxRequest(client, record.userId, reviewChannel.id, reviewMsg.id);
                if (sent) {
                    autoAsked++;
                    // Switch the card's button to "Awaiting Username" so nobody sends a second DM by accident
                    await reviewMsg.edit({ components: [buildReviewButtons(record.userId, record.robloxInGroup === false ? null : record.robloxUsername)] }).catch(() => {});
                } else {
                    couldNotDm.push(`<@${record.userId}>`);
                }
            }
        }
        await saveSession();

        // Post finalize button
        await reviewChannel.send({
            embeds: [new EmbedBuilder()
                .setTitle('📋 All Members Listed Above')
                .setDescription('When you\'re satisfied with all entries, click the button below to send DMs to all members.')
                .setColor(0x2ECC71)],
            components: [buildFinalizeRow()]
        });

        const usernameNote =
            (autoAsked ? `\n🎮 Asked **${autoAsked}** member(s) for their Roblox username by DM — their cards will update as they answer.` : '\n🎮 Everyone already has a saved Roblox username.') +
            (couldNotDm.length ? `\n⚠️ Couldn't DM (DMs closed): ${couldNotDm.join(', ')} — ask them directly, then use **🎮 Request Roblox Username** on their card.` : '');
        await interaction.editReply(`✅ Pay review posted in <#${REVIEW_LOG_CHANNEL_ID}>! Review each member and click **Finalize & Send DMs** when ready.${usernameNote}`);
    },

    async handleButton(interaction, client) {
        const id = interaction.customId;

        // ── Member pressed "Enter Roblox Username" in their DM → show a form ──
        // (Opening the form right away avoids Discord's 3-second timeout; no DB lookup first.)
        if (id.startsWith('pay_roblox_enter_')) {
            const userId = id.replace('pay_roblox_enter_', '');
            if (interaction.user.id !== userId) {
                return interaction.reply({ content: '❌ This button is for someone else.', ephemeral: true });
            }
            const modal = new ModalBuilder()
                .setCustomId(`pay_roblox_modal_${userId}`)
                .setTitle('🎮 Your Roblox Username');
            modal.addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('roblox_username')
                        .setLabel('Roblox username (not display name)')
                        .setStyle(TextInputStyle.Short)
                        .setPlaceholder('e.g. Connor_iRBLX')
                        .setMinLength(3)
                        .setMaxLength(20)
                        .setRequired(true)
                )
            );
            await interaction.showModal(modal);
            return;
        }

        // ── 2-week reminder: "✅ Mark as Paid" for that one member ──
        if (id.startsWith('pay_followup_paid_')) {
            await interaction.deferUpdate();
            const f = await PayFollowUp.findById(id.replace('pay_followup_paid_', '')).catch(() => null);
            if (!f) {
                return interaction.followUp({ content: '❌ Couldn\'t find this reminder.', ephemeral: true });
            }
            try {
                const user = await client.users.fetch(f.memberId);
                await user.send({
                    embeds: [new EmbedBuilder()
                        .setTitle('✅ You\'ve Been Paid! — Kavià Café PR Team')
                        .setDescription(`Hi <@${f.memberId}>! Your scheduled payment of **${f.amount ?? '?'} R$** has been sent. 💜`)
                        .setColor(0x2ECC71)
                        .setFooter({ text: 'Kavià Café — Public Relations Department' })
                        .setTimestamp()]
                });
            } catch { /* DMs closed */ }
            await interaction.message.edit({
                components: [new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`pay_followup_done_${f._id}`)
                        .setLabel(`✅ Paid by ${interaction.user.username}`)
                        .setStyle(ButtonStyle.Success)
                        .setDisabled(true)
                )]
            }).catch(() => {});
            return;
        }

        // Modals must open instantly, so only load the session for buttons that don't open one
        if (!id.startsWith('pay_override_')) await loadSession();

        // ── Override Pay ──
        if (id.startsWith('pay_override_')) {
            const userId = id.replace('pay_override_', '');
            const modal = new ModalBuilder()
                .setCustomId(`pay_override_modal_${userId}`)
                .setTitle('✏️ Override Pay Amount');
            modal.addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('new_amount')
                        .setLabel('New Pay Amount (R$)')
                        .setStyle(TextInputStyle.Short)
                        .setPlaceholder('e.g. 70')
                        .setRequired(true)
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('override_reason')
                        .setLabel('Reason for override')
                        .setStyle(TextInputStyle.Paragraph)
                        .setPlaceholder('e.g. Missed monthly quota, partial LOA, excellent performance...')
                        .setRequired(true)
                )
            );
            await interaction.showModal(modal);
            return;
        }

        // ── LOA — set to 0 ──
        if (id.startsWith('pay_loa_')) {
            const userId = id.replace('pay_loa_', '');
            if (!paySession?.[userId]) {
                return interaction.reply({ content: '❌ Session expired. Run `/pay-calculate` again.', ephemeral: true });
            }
            await interaction.deferUpdate();
            paySession[userId].isLOA = true;
            paySession[userId].finalPay = 0;
            paySession[userId].overrideBy = interaction.user.tag;
            paySession[userId].overrideReason = 'LOA longer than 2 weeks — payment withheld';
            await saveSession();

            const records = Object.values(paySession);
            const idx = records.findIndex(r => r.userId === userId);
            await interaction.message.edit({
                embeds: [buildReviewEmbed(paySession[userId], idx, records.length)],
                components: [buildReviewButtons(userId, paySession[userId].robloxUsername)]
            }).catch(err => console.error('[pay] Could not update review card:', err.message));
            return;
        }

        // ── Request Roblox Username via DM ──
        if (id.startsWith('pay_roblox_')) {
            const userId = id.replace('pay_roblox_', '');
            if (!paySession?.[userId]) {
                return interaction.reply({ content: '❌ Session expired. Run `/pay-calculate` again.', ephemeral: true });
            }
            await interaction.deferReply({ ephemeral: true });

            const sent = await sendRobloxRequest(client, userId, interaction.channel.id, interaction.message.id);
            if (sent) {
                await saveSession();
                await interaction.message.edit({ components: [buildReviewButtons(userId, paySession[userId].robloxUsername)] }).catch(() => {});
                await interaction.editReply(`✅ DM sent to <@${userId}>! They can press a button to enter their Roblox username. The review card will update automatically once they do.`);
            } else {
                await interaction.editReply(`❌ Couldn't DM <@${userId}> — they may have DMs disabled. You can ask them directly.`);
            }
            return;
        }

        // ── Add deduction — show template select menu ──
        if (id.startsWith('pay_deduction_')) {
            const userId = id.replace('pay_deduction_', '');
            if (!paySession?.[userId]) {
                return interaction.reply({ content: '❌ Session expired. Run `/pay-calculate` again.', ephemeral: true });
            }

            const select = new StringSelectMenuBuilder()
                .setCustomId(`pay_deduction_pick_${userId}`)
                .setPlaceholder('Pick a deduction reason...')
                .addOptions(
                    { label: 'Missed QOTD (1 week)',          value: 'Missed QOTD (1 week)__5',           description: '−5 R$',  emoji: '📅' },
                    { label: 'Missed QOTD (2 weeks)',         value: 'Missed QOTD (2 weeks)__10',         description: '−10 R$', emoji: '📅' },
                    { label: 'Missed QOTD (3+ weeks)',        value: 'Missed QOTD (3+ weeks)__15',        description: '−15 R$', emoji: '📅' },
                    { label: 'Missed monthly quota',          value: 'Missed monthly quota__10',          description: '−10 R$', emoji: '📋' },
                    { label: 'Partial quota completion',      value: 'Partial quota completion__5',       description: '−5 R$',  emoji: '📋' },
                    { label: 'Late checkin submission',       value: 'Late checkin submission__5',        description: '−5 R$',  emoji: '⏰' },
                    { label: 'Late topost confirmation',      value: 'Late topost confirmation__5',       description: '−5 R$',  emoji: '⏰' },
                    { label: 'Inactivity / low engagement',   value: 'Inactivity / low engagement__10',  description: '−10 R$', emoji: '💤' },
                    { label: '✏️ Custom (enter manually)',    value: '__custom__',                        description: 'Type your own reason and amount' }
                );

            await interaction.reply({
                content: `Select a deduction reason for **${paySession[userId].displayName}**:`,
                components: [new ActionRowBuilder().addComponents(select)],
                ephemeral: true
            });
            return;
        }

        // ── Finalize & Send DMs ──
        if (id === 'pay_finalize') {
            if (!paySession) {
                return interaction.reply({ content: '❌ No active pay session. Run `/pay-calculate` again.', ephemeral: true });
            }
            await interaction.deferUpdate();

            const records = Object.values(paySession);
            const guild = await client.guilds.fetch(ALLIANCE_GUILD_ID).catch(() => null);
            let dmSuccess = 0;
            let dmFailed = 0;

            // Re-check Kavià group membership right now, in case anyone left since entering their username
            for (const record of records) {
                if (!record.robloxUsername) continue;
                if (record.robloxUserId) {
                    record.robloxInGroup = await checkKaviaGroup(record.robloxUserId);
                } else {
                    const result = await lookupRobloxUser(record.robloxUsername);
                    record.robloxUserId = result.userId;
                    record.robloxInGroup = result.status === 'ok' ? true : result.status === 'not_in_group' ? false : null;
                }
            }
            await saveSession();
            const notInGroupCount = records.filter(r => r.robloxUsername && r.robloxInGroup === false).length;
            const noUsernameCount = records.filter(r => !r.robloxUsername).length;

            for (const record of records) {
                const deductionLines = record.deductions.length
                    ? record.deductions.map(d => `• ${d.label}: −${d.amount} R$`).join('\n')
                    : 'None';

                const manualNote = record.overrideBy
                    ? `\n\n⚠️ **This amount was manually adjusted by ${record.overrideBy}.**\n📝 Reason: ${record.overrideReason}`
                    : '';

                const dmEmbed = new EmbedBuilder()
                    .setTitle('💰 Your Monthly Pay — Kavià Café PR Team')
                    .setColor(record.isLOA ? 0x888888 : 0x9B59B6)
                    .addFields(
                        { name: '🏷️ Role', value: record.role, inline: true },
                        { name: '💵 Base Pay', value: `${record.base} R$`, inline: true },
                        { name: '📉 Deductions', value: deductionLines, inline: false },
                        { name: '✅ Final Pay', value: `**${record.finalPay} R$**`, inline: false },
                        {
                            name: '🎮 Roblox Username',
                            value: !record.robloxUsername
                                ? '*(not provided — contact leadership)*'
                                : record.robloxInGroup === false
                                    ? `${record.robloxUsername}\n❌ This account isn't in the Kavià Café group — join here so you can be paid: ${KAVIA_GROUP_LINK}`
                                    : record.robloxUsername,
                            inline: false
                        }
                    )
                    .setDescription(
                        `Hi <@${record.userId}>! Here is your pay breakdown for this month.${manualNote}\n\n` +
                        `Once leadership has confirmed payment, you'll receive a follow-up message. 💜`
                    )
                    .setFooter({ text: 'Kavià Café — Public Relations Department' })
                    .setTimestamp();

                try {
                    const user = await client.users.fetch(record.userId);
                    await user.send({ embeds: [dmEmbed] });
                    dmSuccess++;
                } catch {
                    dmFailed++;
                }

            }
            const summarySections = buildPaySummarySections(records);

            // DM overseer the full list
            try {
                const overseer = await client.users.fetch(OVERSEER_USER_ID);
                await sendPaySummary(overseer, {
                    title: '📋 Monthly Pay Summary — Kavià PR Team',
                    color: 0x9B59B6,
                    sections: summarySections,
                    fields: [
                        { name: '✅ DMs Sent', value: `${dmSuccess}`, inline: true },
                        { name: '❌ DMs Failed', value: `${dmFailed}`, inline: true },
                        { name: 'Initiated By', value: paySessionInitiator || 'Unknown', inline: true },
                        { name: '❌ Not in Kavià Group', value: `${notInGroupCount}`, inline: true },
                        { name: '🎮 No Username', value: `${noUsernameCount}`, inline: true }
                    ],
                    footer: 'Kavià Café — Pay System',
                    components: buildFollowUpRows(records)
                });
            } catch (e) {
                console.error('Failed to DM overseer:', e);
            }

            // Post final log in channel with Mark as Paid button
            const reviewChannel = await client.channels.fetch(REVIEW_LOG_CHANNEL_ID).catch(() => null);
            if (reviewChannel) {
                await sendPaySummary(reviewChannel, {
                    title: '📋 Pay Finalized — Monthly Summary',
                    color: 0x2ECC71,
                    sections: summarySections,
                    fields: [
                        { name: '✅ DMs Sent', value: `${dmSuccess}`, inline: true },
                        { name: '❌ DMs Failed (open DMs required)', value: `${dmFailed}`, inline: true }
                    ],
                    footer: `Finalized by ${interaction.user.tag}`,
                    components: [
                        new ActionRowBuilder().addComponents(
                            new ButtonBuilder()
                                .setCustomId('pay_mark_paid')
                                .setLabel('📨 Mark as Paid')
                                .setStyle(ButtonStyle.Success)
                        ),
                        ...buildFollowUpRows(records)
                    ]
                });
            }

            await interaction.message.edit({ components: [] }).catch(() => {});
            return;
        }

        // ── Mark as Paid ──
        if (id === 'pay_mark_paid') {
            if (!paySession) {
                return interaction.reply({ content: '❌ No active pay session found. The bot may have restarted.', ephemeral: true });
            }

            // Confirm first
            const allRecords = Object.values(paySession);
            const onHold = allRecords.filter(r => !canBePaid(r));
            await interaction.reply({
                content: `Are you sure you want to DM **${allRecords.length - onHold.length}** member(s) that they have been paid?\n` +
                    (onHold.length
                        ? `⚠️ **${onHold.length}** will be told their payment is **on hold** instead (no Roblox username or not in the group): ${onHold.map(r => `**${r.displayName}**`).join(', ')}\n`
                        : '') +
                    `*(Anyone marked ⏳ not in the group long enough gets their scheduled date instead.)*`,
                components: [new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId('pay_mark_paid_confirm')
                        .setLabel('✅ Yes, Mark All as Paid')
                        .setStyle(ButtonStyle.Success),
                    new ButtonBuilder()
                        .setCustomId('pay_mark_paid_cancel')
                        .setLabel('❌ Cancel')
                        .setStyle(ButtonStyle.Secondary)
                )],
                ephemeral: true
            });
            return;
        }

        if (id === 'pay_mark_paid_confirm') {
            if (!paySession) {
                return interaction.reply({ content: '❌ Session expired.', ephemeral: true });
            }
            await interaction.deferUpdate();
            const records = Object.values(paySession);

            // Members waiting out the 14-day group rule get told their date instead of "you've been paid"
            const waiting = await PayFollowUp.find({
                kind: 'group_wait', done: false, memberId: { $in: records.map(r => r.userId) }
            }).lean().catch(() => []);
            const waitingByMember = new Map(waiting.map(w => [w.memberId, w]));

            const heldNames = [];
            for (const record of records) {
                // No username, or account not in the group → don't say "paid"; ask them to fix it
                if (!canBePaid(record)) {
                    heldNames.push(`**${record.displayName}** (${record.finalPay} R$)`);
                    // When they fix it, whoever pressed Mark as Paid gets a DM with a Mark as Paid button
                    await PayFollowUp.findOneAndUpdate(
                        { kind: 'username', memberId: record.userId, done: false },
                        { requesterId: interaction.user.id, amount: record.finalPay, createdAt: new Date() },
                        { upsert: true }
                    ).catch(() => {});
                    const reason = !record.robloxUsername
                        ? 'we still need your **Roblox username**'
                        : `your Roblox account \`${record.robloxUsername}\` isn't in the **Kavià Café** group (join here: ${KAVIA_GROUP_LINK})`;
                    try {
                        const user = await client.users.fetch(record.userId);
                        await user.send({
                            embeds: [new EmbedBuilder()
                                .setTitle('⏸️ Payment On Hold — Kavià Café PR Team')
                                .setDescription(
                                    `Hi <@${record.userId}>! Everyone else has been paid for this month, but your **${record.finalPay} R$** is on hold because ${reason}.\n\n` +
                                    `Press **🎮 Enter Roblox Username** below (or reply with it). Once it checks out, leadership will be told to send your payment. 💜`
                                )
                                .setColor(0xE67E22)
                                .setFooter({ text: 'Kavià Café — Public Relations Department' })
                                .setTimestamp()],
                            components: [buildRobloxEntryRow(record.userId)]
                        });
                    } catch { /* DMs closed */ }
                    continue;
                }

                const wait = waitingByMember.get(record.userId);
                if (wait) {
                    try {
                        const user = await client.users.fetch(record.userId);
                        await user.send({
                            embeds: [new EmbedBuilder()
                                .setTitle('⏳ Payment Scheduled — Kavià Café PR Team')
                                .setDescription(
                                    `Hi <@${record.userId}>! Everyone else has been paid for this month.\n\n` +
                                    `Roblox only allows group payouts to members who've been in the group for **14 days**, ` +
                                    `so your **${record.finalPay} R$** is scheduled for **<t:${Math.floor(new Date(wait.dueAt).getTime() / 1000)}:D>**. 💜`
                                )
                                .setColor(0xF1C40F)
                                .setFooter({ text: 'Kavià Café — Public Relations Department' })
                                .setTimestamp()]
                        });
                    } catch { /* silent */ }
                    continue;
                }

                const deductionLines = record.deductions.length
                    ? record.deductions.map(d => `• ${d.label}: −${d.amount} R$`).join('\n')
                    : 'No deductions — full base pay!';

                const manualNote = record.overrideBy
                    ? `\n\n⚠️ *This amount was manually adjusted. Reason: ${record.overrideReason}*`
                    : '';

                const paidEmbed = new EmbedBuilder()
                    .setTitle('✅ You\'ve Been Paid! — Kavià Café PR Team')
                    .setColor(0x2ECC71)
                    .setDescription(
                        `Hi <@${record.userId}>! Your payment of **${record.finalPay} R$** has been processed for this month. 💜${manualNote}`
                    )
                    .addFields(
                        { name: '💵 Base Pay', value: `${record.base} R$`, inline: true },
                        { name: '✅ Amount Paid', value: `**${record.finalPay} R$**`, inline: true },
                        { name: '📉 Deductions', value: deductionLines, inline: false }
                    )
                    .setFooter({ text: 'Kavià Café — Public Relations Department' })
                    .setTimestamp();

                try {
                    const user = await client.users.fetch(record.userId);
                    await user.send({ embeds: [paidEmbed] });
                } catch { /* silent */ }
            }

            // Mark the confirm message as used (it's a private message, so edit it through the interaction)
            {
                await interaction.editReply({
                    content: '✅ Done.',
                    components: [new ActionRowBuilder().addComponents(
                        new ButtonBuilder()
                            .setCustomId('pay_mark_paid_done')
                            .setLabel(heldNames.length ? `✅ Paid — ${heldNames.length} on hold` : '✅ Paid — All Members Notified')
                            .setStyle(ButtonStyle.Success)
                            .setDisabled(true)
                    )]
                }).catch(() => {});
            }
            if (heldNames.length) {
                await interaction.followUp({
                    content: `⏸️ Not told they were paid (asked to fix their username instead): ${heldNames.join(', ')}\n` +
                        `You'll get a DM with a **✅ Mark as Paid** button when each one sends a valid username.`,
                    ephemeral: true
                }).catch(() => {});
            }

            // Clear session
            paySession = null;
            paySessionInitiator = null;
            pendingRobloxRequests.clear();
            await saveSession();
            return;
        }

        if (id === 'pay_mark_paid_cancel') {
            await interaction.update({ content: '❌ Cancelled.', components: [] });
            return;
        }
    },

    // ── Deduction template select menu ──
    async handleSelectMenu(interaction, client) {
        const id = interaction.customId;

        // ── ⏳ Not in group long enough → remind whoever picked it in 2 weeks ──
        if (id === 'pay_wait_select') {
            await interaction.deferReply({ ephemeral: true });
            const dueAt = new Date(Date.now() + GROUP_WAIT_MS);
            const dueTs = Math.floor(dueAt.getTime() / 1000);
            const lines = [];

            for (const value of interaction.values) {
                const [memberId, amountStr] = value.split('|');
                const amount = Number(amountStr);

                // Picking the same member again restarts their 2 weeks from now
                await PayFollowUp.findOneAndUpdate(
                    { kind: 'group_wait', memberId, done: false },
                    { requesterId: interaction.user.id, amount, dueAt, createdAt: new Date() },
                    { upsert: true }
                ).catch(err => console.error('[pay] Failed to save 2-week reminder:', err));

                // Let the member know when to expect it
                try {
                    const user = await client.users.fetch(memberId);
                    await user.send({
                        embeds: [new EmbedBuilder()
                            .setTitle('⏳ Payment Scheduled — Kavià Café PR Team')
                            .setDescription(
                                `Hi <@${memberId}>! Roblox only allows group payouts to members who've been in the group for **14 days**.\n\n` +
                                `Your **${amount} R$** is scheduled for **<t:${dueTs}:D>**. Please stay in the Kavià Café group until then. 💜`
                            )
                            .setColor(0xF1C40F)
                            .setFooter({ text: 'Kavià Café — Public Relations Department' })
                            .setTimestamp()]
                    });
                } catch { /* DMs closed — reminder still set */ }

                lines.push(`• <@${memberId}> — ${amount} R$`);
            }

            await interaction.editReply(`⏳ Got it — I'll DM you on **<t:${dueTs}:F>** to pay:\n${lines.join('\n')}`);
            return;
        }

        // ── 🎮 Request Roblox username again ──
        if (id === 'pay_rerequest_select') {
            await interaction.deferReply({ ephemeral: true });
            await loadSession();
            const sentTo = [];
            const failed = [];

            for (const value of interaction.values) {
                const [memberId] = value.split('|');

                // Update their review card when they answer, if this month's review is still open
                let channelId = null, messageId = null;
                if (paySession?.[memberId]) {
                    const card = await findReviewCard(client, memberId);
                    if (card) { channelId = card.channel.id; messageId = card.id; }
                }

                const sent = await sendRobloxRequest(client, memberId, channelId, messageId);
                if (!sent) { failed.push(`<@${memberId}>`); continue; }

                // Remember to tell whoever asked once they answer (saved, so it survives restarts)
                await PayFollowUp.findOneAndUpdate(
                    { kind: 'username', memberId, requesterId: interaction.user.id, done: false },
                    { createdAt: new Date() },
                    { upsert: true }
                ).catch(() => {});
                sentTo.push(`<@${memberId}>`);
            }
            if (paySession) await saveSession();

            await interaction.editReply(
                (sentTo.length ? `🎮 Asked for their Roblox username again: ${sentTo.join(', ')}\nI'll DM you when they answer.` : '') +
                (failed.length ? `\n⚠️ Couldn't DM (DMs closed): ${failed.join(', ')}` : '')
            );
            return;
        }

        if (id.startsWith('pay_deduction_pick_')) {
            const userId = id.replace('pay_deduction_pick_', '');
            // The "Custom" option opens a form, which must happen instantly — skip the DB load for it
            if (interaction.values[0] !== '__custom__') await loadSession();
            if (interaction.values[0] !== '__custom__' && !paySession?.[userId]) {
                return interaction.update({ content: '❌ Session expired.', components: [] });
            }

            const value = interaction.values[0];

            // Custom path — show modal
            if (value === '__custom__') {
                const modal = new ModalBuilder()
                    .setCustomId(`pay_deduction_modal_${userId}`)
                    .setTitle('➕ Custom Deduction');
                modal.addComponents(
                    new ActionRowBuilder().addComponents(
                        new TextInputBuilder()
                            .setCustomId('deduction_label')
                            .setLabel('Reason for deduction')
                            .setStyle(TextInputStyle.Short)
                            .setPlaceholder('e.g. Missed monthly quota')
                            .setRequired(true)
                    ),
                    new ActionRowBuilder().addComponents(
                        new TextInputBuilder()
                            .setCustomId('deduction_amount')
                            .setLabel('Amount to deduct (R$)')
                            .setStyle(TextInputStyle.Short)
                            .setPlaceholder('e.g. 10')
                            .setRequired(true)
                    )
                );
                await interaction.showModal(modal);
                return;
            }

            // Template path — value format is "Label__amount"
            const lastDunder = value.lastIndexOf('__');
            const label = value.substring(0, lastDunder);
            const amount = parseInt(value.substring(lastDunder + 2));

            if (isNaN(amount) || amount <= 0) {
                return interaction.update({ content: '❌ Invalid template.', components: [] });
            }

            paySession[userId].deductions.push({ label, amount });
            paySession[userId].finalPay = Math.max(0, paySession[userId].finalPay - amount);
            if (!paySession[userId].overrideBy) {
                paySession[userId].overrideBy = interaction.user.tag;
                paySession[userId].overrideReason = `Deduction added: ${label}`;
            }
            await saveSession();

            // Update the review embed — find it in the channel
            const records = Object.values(paySession);
            const idx = records.findIndex(r => r.userId === userId);

            // Dismiss the select menu, then update the review message
            await interaction.update({ content: `✅ Deduction applied: **${label}** (−${amount} R$)`, components: [] });

            // Find and edit the original review message
            try {
                const reviewChannel = await client.channels.fetch(REVIEW_LOG_CHANNEL_ID).catch(() => null);
                if (reviewChannel) {
                    // Scan recent messages to find the one for this userId
                    const messages = await reviewChannel.messages.fetch({ limit: 50 }).catch(() => null);
                    if (messages) {
                        const reviewMsg = messages.find(m =>
                            m.author.id === client.user.id &&
                            m.components?.length > 0 &&
                            m.components[0]?.components?.some(c => c.customId?.includes(`pay_override_${userId}`))
                        );
                        if (reviewMsg) {
                            await reviewMsg.edit({
                                embeds: [buildReviewEmbed(paySession[userId], idx, records.length)],
                                components: [buildReviewButtons(userId, paySession[userId].robloxUsername)]
                            });
                        }
                    }
                }
            } catch (err) {
                console.error('Failed to update review embed after template deduction:', err);
            }
        }
    },

    // ── Called once from index.js when the bot starts: sends due 2-week pay reminders ──
    startFollowUpLoop(client) {
        runFollowUps(client).catch(err => console.error('[pay] Follow-up check failed:', err));
        setInterval(() => {
            runFollowUps(client).catch(err => console.error('[pay] Follow-up check failed:', err));
        }, FOLLOWUP_CHECK_MS);
        console.log('✅ Pay follow-up reminders running');
    },

    // ── Called from index.js messageCreate for DM replies to Roblox username requests ──
    async handleDM(message, client) {
        await loadSession();
        const userId = message.author.id;
        if (!(await isAwaitingUsername(userId))) return; // not waiting on this user

        const outcome = await acceptRobloxUsername(userId, message.content, client);
        if (!outcome.ok) {
            // Tell them instead of silently ignoring the reply
            await message.reply(`${outcome.text}\nReply again with just your username, or press **🎮 Enter Roblox Username** on the message above.`).catch(() => {});
            return;
        }
        await message.reply({ embeds: [usernameSavedEmbed(outcome.name, outcome.inGroup)] }).catch(() => {});
    },

    async handleModal(interaction, client) {
        const id = interaction.customId;

        // ── Member submitted their Roblox username from the DM form ──
        if (id.startsWith('pay_roblox_modal_')) {
            const userId = id.replace('pay_roblox_modal_', '');
            await interaction.deferReply();

            // Checks the account exists and is in the Kavià group before saving (button stays active to retry)
            const outcome = await acceptRobloxUsername(userId, interaction.fields.getTextInputValue('roblox_username'), client);
            if (!outcome.ok) {
                return interaction.editReply(`${outcome.text}\nPress **🎮 Enter Roblox Username** again when you're ready.`);
            }
            await interaction.editReply({ embeds: [usernameSavedEmbed(outcome.name, outcome.inGroup)] });

            // Mark the DM button as done
            await interaction.message?.edit({ components: [buildRobloxEntryRow(userId, '✅ Username Saved')] }).catch(() => {});
            return;
        }

        await loadSession();

        // ── Override modal ──
        if (id.startsWith('pay_override_modal_')) {
            const userId = id.replace('pay_override_modal_', '');
            if (!paySession?.[userId]) {
                return interaction.reply({ content: '❌ Session expired.', ephemeral: true });
            }
            await interaction.deferUpdate();

            const newAmount = parseInt(interaction.fields.getTextInputValue('new_amount'));
            const reason = interaction.fields.getTextInputValue('override_reason');

            if (isNaN(newAmount) || newAmount < 0) {
                return interaction.followUp({ content: '❌ Invalid amount.', ephemeral: true });
            }

            paySession[userId].finalPay = newAmount;
            paySession[userId].overrideBy = interaction.user.tag;
            paySession[userId].overrideReason = reason;
            paySession[userId].isLOA = false;
            await saveSession();

            const records = Object.values(paySession);
            const idx = records.findIndex(r => r.userId === userId);
            await interaction.message.edit({
                embeds: [buildReviewEmbed(paySession[userId], idx, records.length)],
                components: [buildReviewButtons(userId, paySession[userId].robloxUsername)]
            }).catch(err => console.error('[pay] Could not update review card:', err.message));
            return;
        }

        // ── Add deduction modal ──
        if (id.startsWith('pay_deduction_modal_')) {
            const userId = id.replace('pay_deduction_modal_', '');
            if (!paySession?.[userId]) {
                return interaction.reply({ content: '❌ Session expired.', ephemeral: true });
            }
            await interaction.deferUpdate();

            const label = interaction.fields.getTextInputValue('deduction_label');
            const amount = parseInt(interaction.fields.getTextInputValue('deduction_amount'));

            if (isNaN(amount) || amount <= 0) {
                return interaction.followUp({ content: '❌ Invalid deduction amount.', ephemeral: true });
            }

            paySession[userId].deductions.push({ label, amount });
            paySession[userId].finalPay = Math.max(0, paySession[userId].finalPay - amount);
            if (!paySession[userId].overrideBy) {
                paySession[userId].overrideBy = interaction.user.tag;
                paySession[userId].overrideReason = `Manual deduction added: ${label}`;
            }
            await saveSession();

            // This form was opened from the private deduction dropdown, so close that and update the card itself
            await interaction.editReply({ content: `✅ Deduction applied: **${label}** (−${amount} R$)`, components: [] }).catch(() => {});
            await updateReviewCard(client, userId);
            return;
        }
    }
};