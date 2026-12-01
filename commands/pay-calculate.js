const {
    SlashCommandBuilder, EmbedBuilder, ActionRowBuilder,
    ButtonBuilder, ButtonStyle, ModalBuilder,
    TextInputBuilder, TextInputStyle, StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder
} = require('discord.js');
const { QotdSchedule, PaySession, StaffRobloxUsername } = require('../db');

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
async function saveRobloxUsername(userId, robloxUsername, client) {
    paySession[userId].robloxUsername = robloxUsername;
    const request = pendingRobloxRequests.get(userId);
    pendingRobloxRequests.delete(userId);
    await saveSession();
    await StaffRobloxUsername.findOneAndUpdate(
        { userId },
        { robloxUsername, updatedAt: new Date() },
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

function usernameSavedEmbed(robloxUsername) {
    return new EmbedBuilder()
        .setTitle('✅ Roblox Username Saved!')
        .setDescription(`Got it! Your Roblox username **${robloxUsername}** has been saved for this month's payment. 💜`)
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

    // Use the username they gave in a previous month, if any
    const saved = await StaffRobloxUsername.findOne({ userId: member.id }).lean().catch(() => null);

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
        robloxUsername: saved?.robloxUsername || null
    };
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
            { name: '✅ Final Pay', value: payDisplay, inline: false }
        )
        .setFooter({ text: `Member ${index + 1} of ${total} • React buttons below to adjust` })
        .setTimestamp();

    if (record.overrideReason) {
        embed.addFields({ name: '📝 Override Reason', value: record.overrideReason, inline: false });
    }

    embed.addFields({
        name: '🎮 Roblox Username',
        value: record.robloxUsername || '*(not yet provided)*',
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
            if (!record.robloxUsername) {
                const sent = await sendRobloxRequest(client, record.userId, reviewChannel.id, reviewMsg.id);
                if (sent) {
                    autoAsked++;
                    // Switch the card's button to "Awaiting Username" so nobody sends a second DM by accident
                    await reviewMsg.edit({ components: [buildReviewButtons(record.userId, null)] }).catch(() => {});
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
            });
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
            const logLines = [];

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
                        { name: '🎮 Roblox Username', value: record.robloxUsername || '*(not provided — contact leadership)*', inline: true }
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

                const overrideTag = record.overrideBy ? ` [⚠️ Manual Override by ${record.overrideBy}: ${record.overrideReason}]` : '';
                const loaTag = record.isLOA ? ' [🏖️ LOA — 0 Pay]' : '';
                const robloxTag = record.robloxUsername ? ` | 🎮 ${record.robloxUsername}` : ' | 🎮 *(no username)*';
                logLines.push(`• **${record.displayName}** (${record.role}): **${record.finalPay} R$**${loaTag}${overrideTag}${robloxTag}`);
            }

            // DM overseer the full list
            try {
                const overseer = await client.users.fetch(OVERSEER_USER_ID);
                const overseerEmbed = new EmbedBuilder()
                    .setTitle('📋 Monthly Pay Summary — Kavià PR Team')
                    .setDescription(logLines.join('\n'))
                    .setColor(0x9B59B6)
                    .addFields(
                        { name: '✅ DMs Sent', value: `${dmSuccess}`, inline: true },
                        { name: '❌ DMs Failed', value: `${dmFailed}`, inline: true },
                        { name: 'Initiated By', value: paySessionInitiator || 'Unknown', inline: true }
                    )
                    .setFooter({ text: 'Kavià Café — Pay System' })
                    .setTimestamp();
                await overseer.send({ embeds: [overseerEmbed] });
            } catch (e) {
                console.error('Failed to DM overseer:', e);
            }

            // Post final log in channel with Mark as Paid button
            const reviewChannel = await client.channels.fetch(REVIEW_LOG_CHANNEL_ID).catch(() => null);
            if (reviewChannel) {
                await reviewChannel.send({
                    embeds: [new EmbedBuilder()
                        .setTitle('📋 Pay Finalized — Monthly Summary')
                        .setDescription(logLines.join('\n'))
                        .setColor(0x2ECC71)
                        .addFields(
                            { name: '✅ DMs Sent', value: `${dmSuccess}`, inline: true },
                            { name: '❌ DMs Failed (open DMs required)', value: `${dmFailed}`, inline: true }
                        )
                        .setFooter({ text: `Finalized by ${interaction.user.tag}` })
                        .setTimestamp()],
                    components: [new ActionRowBuilder().addComponents(
                        new ButtonBuilder()
                            .setCustomId('pay_mark_paid')
                            .setLabel('📨 Mark as Paid')
                            .setStyle(ButtonStyle.Success)
                    )]
                });
            }

            await interaction.message.edit({ components: [] });
            return;
        }

        // ── Mark as Paid ──
        if (id === 'pay_mark_paid') {
            if (!paySession) {
                return interaction.reply({ content: '❌ No active pay session found. The bot may have restarted.', ephemeral: true });
            }

            // Confirm first
            await interaction.reply({
                content: `Are you sure you want to DM all **${Object.keys(paySession).length}** members that they have been paid?`,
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

            for (const record of records) {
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

            // Mark the button as used
            const reviewChannel = await client.channels.fetch(REVIEW_LOG_CHANNEL_ID).catch(() => null);
            if (reviewChannel) {
                await interaction.message.edit({
                    components: [new ActionRowBuilder().addComponents(
                        new ButtonBuilder()
                            .setCustomId('pay_mark_paid_done')
                            .setLabel('✅ Paid — All Members Notified')
                            .setStyle(ButtonStyle.Success)
                            .setDisabled(true)
                    )]
                });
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

    // ── Called from index.js messageCreate for DM replies to Roblox username requests ──
    async handleDM(message, client) {
        await loadSession();
        const userId = message.author.id;
        if (!pendingRobloxRequests.has(userId)) return; // not waiting on this user
        if (!paySession?.[userId]) {
            pendingRobloxRequests.delete(userId);
            await saveSession();
            return;
        }

        const robloxUsername = message.content.trim().replace(/^@/, '');
        if (!isValidRobloxUsername(robloxUsername)) {
            // Tell them instead of silently ignoring the reply
            await message.reply(
                `❌ That doesn't look like a Roblox username. Usernames are 3–20 letters, numbers or underscores, with no spaces.\n` +
                `Reply again with just your username, or press **🎮 Enter Roblox Username** on the message above.`
            ).catch(() => {});
            return;
        }

        await saveRobloxUsername(userId, robloxUsername, client);
        await message.reply({ embeds: [usernameSavedEmbed(robloxUsername)] }).catch(() => {});
    },

    async handleModal(interaction, client) {
        const id = interaction.customId;

        // ── Member submitted their Roblox username from the DM form ──
        if (id.startsWith('pay_roblox_modal_')) {
            const userId = id.replace('pay_roblox_modal_', '');
            await interaction.deferReply();
            await loadSession();

            if (!paySession?.[userId]) {
                return interaction.editReply('❌ This pay request is no longer active. Please message PR Leadership with your Roblox username.');
            }

            const robloxUsername = interaction.fields.getTextInputValue('roblox_username').trim().replace(/^@/, '');
            if (!isValidRobloxUsername(robloxUsername)) {
                return interaction.editReply('❌ That doesn\'t look like a Roblox username (3–20 letters, numbers or underscores, no spaces). Press the button again to retry.');
            }

            await saveRobloxUsername(userId, robloxUsername, client);
            await interaction.editReply({ embeds: [usernameSavedEmbed(robloxUsername)] });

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
            });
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

            const records = Object.values(paySession);
            const idx = records.findIndex(r => r.userId === userId);
            await interaction.message.edit({
                embeds: [buildReviewEmbed(paySession[userId], idx, records.length)],
                components: [buildReviewButtons(userId, paySession[userId].robloxUsername)]
            });
            return;
        }
    }
};