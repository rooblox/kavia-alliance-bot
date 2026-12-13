const path = require('path');
const {
    SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
    ModalBuilder, TextInputBuilder, TextInputStyle, StringSelectMenuBuilder, UserSelectMenuBuilder,
    AttachmentBuilder, ChannelType, PermissionFlagsBits
} = require('discord.js');
const { Alliance, RepRequest } = require('../db');
const { postTeamLog, TEAM_ROLE_MAP, TEAM_CATEGORY_MAP } = require('../utils/teamLog');

// ══════════════════════════════════════════════════════════════
//  Rep requests
//  • A panel in #request-a-rep lets alliance reps request a new Kavià rep or a replacement.
//  • Requests go to #rep-request for staff with buttons: Assign Rep, More Info, Move Team, Decline.
//  • Everything is saved in MongoDB, so every button keeps working after a restart.
// ══════════════════════════════════════════════════════════════

const ALLIANCE_GUILD_ID      = '1385081586285940796';
const PANEL_CHANNEL_NAME     = 'request-a-rep';
const PANEL_CATEGORY_ID      = '1417980340953288704';
const STAFF_CHANNEL_NAME     = 'rep-request';
const STAFF_PING_ROLE_ID     = '1417981534421520515'; // staff role (pinged for new requests)
const BOT_PERMS_ROLE_ID      = '1485100238715883720'; // can use the staff buttons
const ALLIED_REPS_ROLE_ID    = '1417866883750957188'; // alliance reps (can see the panel)
const BANNER_FILE            = 'rep_request_banner.png';
const BANNER_PATH            = path.join(__dirname, '..', BANNER_FILE);
const COLOR                  = 0x9B59B6;

// Short-lived drafts while someone fills in a request / assigns a rep.
// If the bot restarts mid-way, they just press the button again.
const requestDrafts = new Map(); // userId → { type, alliances: [...], chosen }
const assignDrafts  = new Map(); // `${staffId}:${requestId}` → { newIds, removeIds }

// ── Helpers ──────────────────────────────────────────────────

const ts = date => `<t:${Math.floor(new Date(date).getTime() / 1000)}:f>`;
const clip = (text, max) => (text && text.length > max ? text.slice(0, max - 1) + '…' : text || '');
const requestLabel = type => ({ new: 'rep', replace: 'replacement', team: 'team change' }[type] || 'rep');
const isClosed = status => ['assigned', 'declined', 'moved'].includes(status);
const linkOrNA = v => (v && v.trim() && v.trim().toUpperCase() !== 'N/A' ? v.trim() : 'N/A');

function isStaff(member) {
    return !!member?.roles?.cache && (member.roles.cache.has(BOT_PERMS_ROLE_ID) || member.roles.cache.has(STAFF_PING_ROLE_ID));
}

async function getAllianceGuild(client) {
    return client.guilds.cache.get(ALLIANCE_GUILD_ID) || await client.guilds.fetch(ALLIANCE_GUILD_ID).catch(() => null);
}

async function getStaffChannel(client) {
    const guild = await getAllianceGuild(client);
    return guild?.channels.cache.find(ch => ch.name === STAFF_CHANNEL_NAME)
        || client.channels.cache.find(ch => ch.name === STAFF_CHANNEL_NAME)
        || null;
}

// Alliances this person is a rep for (listed as a rep, or has the alliance's rep role)
async function findMyAlliances(member) {
    const all = await Alliance.find({}).lean().catch(() => []);
    return all.filter(a =>
        (a.theirRepIds || []).includes(member.id) ||
        (a.repRoleId && member.roles.cache.has(a.repRoleId)));
}

// ── Panel ────────────────────────────────────────────────────

function panelMessage() {
    const embed = new EmbedBuilder()
        .setTitle('🤝 Request a Kavià Rep')
        .setDescription(
            'Need a Kavià Café representative for your alliance? Use the buttons below — it only takes a minute.\n\n' +
            '**🙋 Request New Rep** — your alliance needs a new Kavià rep (or a second one).\n' +
            '**🔄 Replace a Current Rep** — you\'d like a different rep. You\'ll be asked for a reason.\n' +
            '**🔀 Request a Team Change** — you\'d like your alliance moved to a different Kavià team.\n\n' +
            'If your alliance is already partnered with us, your links are filled in for you — just check they\'re still up to date.\n' +
            'You\'ll get a DM as soon as a rep is assigned. 💜'
        )
        .setColor(COLOR)
        .setImage(`attachment://${BANNER_FILE}`)
        .setFooter({ text: 'Kavià Café — Alliance Program' });

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('rr_new').setLabel('🙋 Request New Rep').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId('rr_replace').setLabel('🔄 Replace a Current Rep').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId('rr_team').setLabel('🔀 Request a Team Change').setStyle(ButtonStyle.Secondary)
    );

    return {
        embeds: [embed],
        components: [row],
        files: [new AttachmentBuilder(BANNER_PATH, { name: BANNER_FILE })]
    };
}

// On startup: make sure #request-a-rep exists and has the panel
async function ensurePanel(client) {
    try {
        const guild = await getAllianceGuild(client);
        if (!guild) return;

        let channel = guild.channels.cache.find(ch => ch.name === PANEL_CHANNEL_NAME && ch.type === ChannelType.GuildText);
        if (channel && channel.parentId !== PANEL_CATEGORY_ID) {
            await channel.setParent(PANEL_CATEGORY_ID, { lockPermissions: false })
                .then(() => console.log(`✅ Moved #${PANEL_CHANNEL_NAME} into its category`))
                .catch(err => console.error(`[rep-request] Couldn't move #${PANEL_CHANNEL_NAME}:`, err.message));
        }
        if (!channel) {
            channel = await guild.channels.create({
                name: PANEL_CHANNEL_NAME,
                type: ChannelType.GuildText,
                parent: PANEL_CATEGORY_ID,
                topic: 'Request a new Kavià rep for your alliance, or ask to replace one.',
                permissionOverwrites: [
                    { id: guild.roles.everyone, deny: [PermissionFlagsBits.ViewChannel] },
                    { id: ALLIED_REPS_ROLE_ID, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory], deny: [PermissionFlagsBits.SendMessages] },
                    { id: STAFF_PING_ROLE_ID, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] },
                    { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.ReadMessageHistory] }
                ]
            });
            console.log(`✅ Created #${PANEL_CHANNEL_NAME}`);
        }

        const recent = await channel.messages.fetch({ limit: 20 }).catch(() => null);
        const panels = recent?.filter(m =>
            m.author.id === client.user.id &&
            m.components?.[0]?.components?.some(c => c.customId === 'rr_new'));
        const current = panels?.find(m => m.components[0].components.some(c => c.customId === 'rr_team'));
        // Remove older panels (e.g. the 2-button version) so only the current one shows
        for (const [, old] of panels || []) if (old.id !== current?.id) await old.delete().catch(() => {});
        if (!current) {
            await channel.send(panelMessage());
            console.log(`✅ Posted rep request panel in #${PANEL_CHANNEL_NAME}`);
        }
    } catch (err) {
        console.error('[rep-request] Could not set up the panel:', err);
    }
}

// ── Staff message ────────────────────────────────────────────

async function buildStaffMessage(req) {
    const alliance = req.registered ? await Alliance.findOne({ groupName: req.groupName }).lean().catch(() => null) : null;
    const isReplace = req.type === 'replace';
    const isTeam = req.type === 'team';
    const closed = isClosed(req.status);

    const statusText = {
        open: '🟢 Open — waiting for a rep',
        partial: `🟡 ${req.assigned.length} of ${req.count} assigned: ${req.assigned.map(id => `<@${id}>`).join(', ')}`,
        assigned: `✅ Assigned: ${req.assigned.map(id => `<@${id}>`).join(', ')}`,
        declined: `❌ Declined by <@${req.declinedBy}>\n> ${clip(req.declineReason, 900)}`,
        moved: `✅ Moved to Team ${req.movedTo}`
    }[req.status];

    const color = { open: isTeam ? 0x9B59B6 : isReplace ? 0x3498DB : 0x2ECC71, partial: 0xF1C40F, assigned: 0x95A5A6, declined: 0xE74C3C, moved: 0x95A5A6 }[req.status];

    const embed = new EmbedBuilder()
        .setTitle(`${isTeam ? '🔀 Team Change Request' : isReplace ? '🔄 Rep Replacement Request' : '📥 New Rep Request'} — ${clip(req.groupName, 200)}`)
        .setColor(color)
        .addFields(
            {
                name: '🏛️ Alliance',
                value: alliance
                    ? `**${alliance.groupName}**${alliance.team ? ` · Team ${alliance.team}` : ' · no team'}${alliance.welcomeChannelId ? ` · <#${alliance.welcomeChannelId}>` : ''}`
                    : `**${clip(req.groupName, 200)}**\n⚠️ Not in the bot yet — run \`/alliance-add\` to set it up`,
                inline: false
            },
            { name: '🙋 Requested By', value: `<@${req.requesterId}>`, inline: true },
            ...(isTeam ? [] : [{ name: '👥 Reps Needed', value: `${req.count}`, inline: true }]),
            { name: '🕒 Submitted', value: ts(req.createdAt), inline: true }
        );

    if (alliance) {
        const ours = alliance.ourRepIds || [];
        embed.addFields({ name: '🧑‍🤝‍🧑 Current Kavià Reps', value: ours.length ? clip(ours.map(id => `<@${id}>`).join(' '), 1024) : 'None', inline: false });
    }
    if (isReplace || isTeam) {
        embed.addFields({ name: isTeam ? '📝 Reason for Team Change' : '📝 Reason for Replacement', value: clip(req.reason || 'No reason given', 1024), inline: false });
    }

    if (!isTeam) embed.addFields({
        name: '🔗 Links',
        value: clip(`**Discord:** ${req.discordLink}\n**Roblox:** ${req.robloxLink}\n**Alliance server:** ${req.allianceLink}`, 1024),
        inline: false
    });

    for (const q of (req.qa || []).slice(-3)) {
        embed.addFields({
            name: '💬 More Info',
            value: clip(`**<@${q.askedBy}> asked:** ${q.question}\n**Answer:** ${q.answer || '*waiting for a reply…*'}`, 1024),
            inline: false
        });
    }

    embed.addFields({ name: '📌 Status', value: statusText, inline: false })
        .setFooter({ text: `Request ID: ${req._id}` });

    const components = closed ? [] : [new ActionRowBuilder().addComponents(
        ...(isTeam ? [] : [new ButtonBuilder().setCustomId(`rr_s_assign_${req._id}`).setLabel('✅ Assign Rep').setStyle(ButtonStyle.Success)]),
        ...(isTeam && alliance ? [new ButtonBuilder().setCustomId(`rr_s_move_${req._id}`).setLabel('🔀 Move Team').setStyle(ButtonStyle.Success)] : []),
        new ButtonBuilder().setCustomId(`rr_s_info_${req._id}`).setLabel('❓ More Info').setStyle(ButtonStyle.Secondary),
        ...(!isTeam && alliance ? [new ButtonBuilder().setCustomId(`rr_s_move_${req._id}`).setLabel('🔀 Move Team').setStyle(ButtonStyle.Secondary)] : []),
        new ButtonBuilder().setCustomId(`rr_s_decline_${req._id}`).setLabel('❌ Decline').setStyle(ButtonStyle.Danger)
    )];

    return { embeds: [embed], components };
}

// Status card in the alliance's own channel — what the alliance sees, updated live
function buildAllianceStatus(req) {
    const isTeam = req.type === 'team';
    const title = { new: '📋 Rep Request', replace: '📋 Rep Replacement Request', team: '📋 Team Change Request' }[req.type];
    const unanswered = (req.qa || []).some(q => !q.answer);

    const status = {
        open: unanswered ? '❓ **Staff need more info** — check your DMs and press 💬 Reply.' : '⏳ **Pending** — Kavià staff will review it soon.',
        partial: `🟡 **${req.assigned.length} of ${req.count} reps assigned** — ${req.assigned.map(id => `<@${id}>`).join(', ')}. Still finding the rest.`,
        assigned: `✅ **Done!** Your new Kavià rep${req.assigned.length > 1 ? 's' : ''}: ${req.assigned.map(id => `<@${id}>`).join(', ')}`,
        declined: `❌ **Declined**\n> ${clip(req.declineReason, 900)}`,
        moved: `✅ **Done!** You've been moved to **Team ${req.movedTo}**.`
    }[req.status];

    const color = { open: unanswered ? 0xF1C40F : COLOR, partial: 0xF1C40F, assigned: 0x2ECC71, declined: 0xE74C3C, moved: 0x2ECC71 }[req.status];

    const embed = new EmbedBuilder()
        .setTitle(`${title} — ${clip(req.groupName, 200)}`)
        .setColor(color)
        .addFields(
            { name: '🙋 Requested By', value: `<@${req.requesterId}>`, inline: true },
            ...(isTeam ? [] : [{ name: '👥 Reps', value: `${req.count}`, inline: true }]),
            { name: '🕒 Submitted', value: ts(req.createdAt), inline: true },
            ...(req.reason ? [{ name: '📝 Reason', value: clip(req.reason, 1024), inline: false }] : []),
            { name: '📌 Status', value: status, inline: false }
        )
        .setFooter({ text: 'This updates automatically • Kavià Café — Alliance Program' })
        .setTimestamp();
    return { embeds: [embed] };
}

async function postAllianceStatus(client, req) {
    if (!req.registered) return;
    const alliance = await Alliance.findOne({ groupName: req.groupName }).lean().catch(() => null);
    if (!alliance?.welcomeChannelId) return;
    const ch = await client.channels.fetch(alliance.welcomeChannelId).catch(() => null);
    if (!ch) return;
    const msg = await ch.send(buildAllianceStatus(req)).catch(err => { console.error('[rep-request] Could not post status in alliance channel:', err.message); return null; });
    if (msg) {
        req.allianceChannelId = ch.id;
        req.allianceMessageId = msg.id;
        await req.save();
    }
}

async function refreshAllianceStatus(client, req) {
    if (!req.allianceChannelId || !req.allianceMessageId) return;
    const ch = await client.channels.fetch(req.allianceChannelId).catch(() => null);
    const msg = ch ? await ch.messages.fetch(req.allianceMessageId).catch(() => null) : null;
    if (msg) await msg.edit(buildAllianceStatus(req)).catch(() => {});
}

async function refreshStaffMessage(client, req) {
    await refreshAllianceStatus(client, req);
    if (!req.staffChannelId || !req.staffMessageId) return null;
    const channel = await client.channels.fetch(req.staffChannelId).catch(() => null);
    const msg = channel ? await channel.messages.fetch(req.staffMessageId).catch(() => null) : null;
    if (msg) await msg.edit(await buildStaffMessage(req)).catch(err => console.error('[rep-request] Could not update staff message:', err.message));
    return msg;
}

async function teamLog(client, req, title, description, color) {
    if (!req.registered) return;
    const alliance = await Alliance.findOne({ groupName: req.groupName }).lean().catch(() => null);
    if (!alliance?.team) return;
    await postTeamLog(client, alliance.team, alliance.groupName,
        new EmbedBuilder().setTitle(title).setDescription(description).setColor(color).setTimestamp()
    ).catch(() => {});
}

async function dmUser(client, userId, payload) {
    try {
        const user = await client.users.fetch(userId);
        await user.send(payload);
        return true;
    } catch {
        return false;
    }
}

// ── Creating a request ───────────────────────────────────────

async function createRequest(client, data) {
    const open = await RepRequest.findOne({ groupName: data.groupName, type: data.type, status: { $in: ['open', 'partial'] } }).lean().catch(() => null);
    if (open) {
        return { ok: false, error: `There's already an open ${requestLabel(data.type)} request for **${data.groupName}** (sent ${ts(open.createdAt)}). Staff will get to it soon!` };
    }

    const staffChannel = await getStaffChannel(client);
    if (!staffChannel) return { ok: false, error: 'The staff request channel couldn\'t be found. Please let Kavià leadership know.' };

    const req = await RepRequest.create(data);
    const msg = await staffChannel.send({
        content: `<@&${STAFF_PING_ROLE_ID}>`,
        ...(await buildStaffMessage(req)),
        allowedMentions: { roles: [STAFF_PING_ROLE_ID] }
    });
    req.staffChannelId = staffChannel.id;
    req.staffMessageId = msg.id;
    await req.save();
    await postAllianceStatus(client, req);
    return { ok: true, req };
}

// ── Requester: forms ─────────────────────────────────────────

function countInput() {
    return new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('count').setLabel('How many reps do you need? (1 or 2)')
            .setStyle(TextInputStyle.Short).setMinLength(1).setMaxLength(1).setPlaceholder('1').setRequired(true));
}

function reasonInput() {
    return new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('reason').setLabel('Why would you like a replacement?')
            .setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(true)
            .setPlaceholder('Include which rep, if you can'));
}

function linkInput(id, label, value) {
    const input = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(TextInputStyle.Short).setMaxLength(300).setRequired(true);
    if (value && value !== 'N/A') input.setValue(value.slice(0, 300));
    return new ActionRowBuilder().addComponents(input);
}

// The "are these links still good?" step for a registered alliance
function confirmLinksMessage(type, alliance) {
    if (type === 'team') {
        return {
            embeds: [new EmbedBuilder()
                .setTitle(`🔀 Request a Team Change — ${alliance.groupName}`)
                .setDescription(`**${alliance.groupName}** is currently on ${alliance.team ? `**Team ${alliance.team}**` : '**no team**'}.\nPress **Continue** to tell us why you'd like to change.`)
                .setColor(COLOR)],
            components: [new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('rr_go_team').setLabel('📝 Continue').setStyle(ButtonStyle.Primary))]
        };
    }
    const embed = new EmbedBuilder()
        .setTitle(`${type === 'replace' ? '🔄 Replace a Rep' : '🙋 Request a New Rep'} — ${alliance.groupName}`)
        .setDescription('Are these links still good to send to your new rep?')
        .addFields(
            { name: 'Discord', value: alliance.discordLink || 'N/A', inline: false },
            { name: 'Roblox', value: alliance.robloxLink || 'N/A', inline: false },
            { name: 'Alliance server', value: alliance.allianceServerLink || 'N/A', inline: false }
        )
        .setColor(COLOR);
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`rr_go_${type}`).setLabel('✅ Yes, links are good').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`rr_edit_${type}`).setLabel('✏️ Update links').setStyle(ButtonStyle.Secondary)
    );
    return { embeds: [embed], components: [row] };
}

// Panel button pressed
async function startRequest(interaction, type) {
    await interaction.deferReply({ ephemeral: true });
    const member = interaction.member;
    const mine = await findMyAlliances(member);

    if (!mine.length) {
        if (type === 'replace' || type === 'team') {
            return interaction.editReply(`❌ We couldn't find an alliance you represent, so ${type === 'team' ? 'there\'s no team to change' : 'there\'s no rep to replace'}. If you need a rep, press **🙋 Request New Rep** instead.`);
        }
        requestDrafts.set(interaction.user.id, { type, alliances: [], chosen: null });
        return interaction.editReply({
            content: 'We couldn\'t find your alliance in our system, so please fill in its details.',
            components: [new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('rr_form_new').setLabel('📝 Fill in alliance details').setStyle(ButtonStyle.Primary))]
        });
    }

    requestDrafts.set(interaction.user.id, { type, alliances: mine, chosen: mine.length === 1 ? mine[0] : null });

    if (mine.length > 1) {
        return interaction.editReply({
            content: 'Which alliance is this for?',
            components: [new ActionRowBuilder().addComponents(
                new StringSelectMenuBuilder().setCustomId(`rr_pick_${type}`).setPlaceholder('Pick your alliance')
                    .addOptions(mine.slice(0, 25).map((a, i) => ({ label: clip(a.groupName, 100), value: String(i) }))))]
        });
    }

    return interaction.editReply(confirmLinksMessage(type, mine[0]));
}

// ── Staff: assigning ─────────────────────────────────────────

async function assignMessage(req, alliance, draft) {
    const remaining = Math.max(1, req.count - req.assigned.length);
    const rows = [new ActionRowBuilder().addComponents(
        new UserSelectMenuBuilder().setCustomId(`rr_s_pick_${req._id}`)
            .setPlaceholder(`Pick the new rep${remaining > 1 ? 's' : ''}`)
            .setMinValues(1).setMaxValues(remaining))];

    const ours = alliance?.ourRepIds || [];
    if (req.type === 'replace' && ours.length) {
        const guild = alliance ? await getAllianceGuildFromCache() : null;
        rows.push(new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder().setCustomId(`rr_s_old_${req._id}`)
                .setPlaceholder('Who are they replacing? (optional)')
                .setMinValues(1).setMaxValues(Math.min(ours.length + 1, 25))
                .addOptions([
                    { label: 'Don\'t remove anyone', value: '__none__' },
                    ...ours.slice(0, 24).map(id => ({
                        label: clip(guild?.members.cache.get(id)?.displayName || id, 100),
                        value: id
                    }))
                ])));
    }

    rows.push(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`rr_s_confirm_${req._id}`).setLabel('✅ Assign').setStyle(ButtonStyle.Success)));

    const picked = draft?.newIds?.length ? `\n**New:** ${draft.newIds.map(id => `<@${id}>`).join(', ')}` : '';
    const removing = draft?.removeIds?.length ? `\n**Replacing:** ${draft.removeIds.map(id => `<@${id}>`).join(', ')}` : '';
    return {
        content: `**Assign a rep to ${req.groupName}** (${req.assigned.length}/${req.count} assigned)${picked}${removing}\n` +
            (req.registered
                ? 'They\'ll get the team role (and the alliance\'s rep role, if it has one) and a DM with all the links.'
                : '⚠️ This alliance isn\'t in the bot yet, so no roles are given — they\'ll just get the links by DM. Run `/alliance-add` to set it up.'),
        components: rows
    };
}

let cachedClient = null;
async function getAllianceGuildFromCache() {
    return cachedClient ? getAllianceGuild(cachedClient) : null;
}

async function doAssign(client, req, newIds, removeIds, staffUser) {
    const guild = await getAllianceGuild(client);
    const alliance = req.registered ? await Alliance.findOne({ groupName: req.groupName }).catch(() => null) : null;
    const notes = [];

    newIds = newIds.filter(id => !req.assigned.includes(id)).slice(0, Math.max(0, req.count - req.assigned.length));
    if (!newIds.length) return { ok: false, text: '❌ Nobody new to assign — they may already be assigned to this request.' };

    if (alliance) {
        const teamRoleId = alliance.team ? TEAM_ROLE_MAP[alliance.team] : null;
        const ours = new Set(alliance.ourRepIds || []);

        for (const id of newIds) {
            const member = await guild?.members.fetch(id).catch(() => null);
            if (!member) { notes.push(`⚠️ <@${id}> isn't in the alliance hub, so they got no roles.`); continue; }
            if (teamRoleId) await member.roles.add(teamRoleId, `Assigned as Kavià rep for ${alliance.groupName}`).catch(err => notes.push(`⚠️ Couldn't give <@${id}> the team role: ${err.message}`));
            if (alliance.ourRepRoleId) await member.roles.add(alliance.ourRepRoleId).catch(err => notes.push(`⚠️ Couldn't give <@${id}> the alliance rep role: ${err.message}`));
            ours.add(id);
        }
        for (const id of removeIds) {
            ours.delete(id);
            if (alliance.ourRepRoleId) {
                const member = await guild?.members.fetch(id).catch(() => null);
                if (member) await member.roles.remove(alliance.ourRepRoleId).catch(() => {});
            }
        }
        if (removeIds.length) notes.push('ℹ️ Replaced reps keep their team role (they may rep other alliances on that team). Remove it by hand if needed.');

        alliance.ourRepIds = [...ours];
        alliance.ourReps = alliance.ourRepIds.map(id => `<@${id}>`).join(' ') || 'N/A';
        alliance.markModified('ourRepIds');
        alliance.markModified('ourReps');
        await alliance.save();
    }

    // DM each new rep everything they need
    for (const id of newIds) {
        const sent = await dmUser(client, id, {
            embeds: [new EmbedBuilder()
                .setTitle(`🤝 New Rep Assignment — ${req.groupName}`)
                .setDescription(
                    `Hi <@${id}>! You've been assigned as a **Kavià Café rep** for **${req.groupName}**. 💜\n\n` +
                    'Please join their server using the links below and introduce yourself.' +
                    (alliance?.welcomeChannelId ? `\nTheir channel in the alliance hub: <#${alliance.welcomeChannelId}>` : '')
                )
                .addFields(
                    { name: 'Discord', value: req.discordLink || 'N/A', inline: false },
                    { name: 'Roblox', value: req.robloxLink || 'N/A', inline: false },
                    { name: 'Alliance server', value: req.allianceLink || 'N/A', inline: false },
                    ...(alliance?.team ? [{ name: 'Team', value: `Team ${alliance.team}`, inline: true }] : []),
                    ...(req.type === 'replace' && removeIds.length ? [{ name: 'Replacing', value: removeIds.map(r => `<@${r}>`).join(', '), inline: true }] : [])
                )
                .setColor(COLOR)
                .setFooter({ text: `Assigned by ${staffUser.tag} • Kavià Café — Alliance Program` })
                .setTimestamp()]
        });
        if (!sent) notes.push(`⚠️ Couldn't DM <@${id}> (DMs closed) — send them the links yourself.`);
    }

    // Introduce them in the alliance's channel
    if (alliance?.welcomeChannelId) {
        const ch = await client.channels.fetch(alliance.welcomeChannelId).catch(() => null);
        if (ch) {
            await ch.send({
                embeds: [new EmbedBuilder()
                    .setTitle('👋 Meet Your New Kavià Rep!')
                    .setDescription(
                        `${newIds.map(id => `<@${id}>`).join(' and ')} ${newIds.length > 1 ? 'are' : 'is'} now your Kavià Café representative${newIds.length > 1 ? 's' : ''}! 💜` +
                        (removeIds.length ? `\nThey're taking over from ${removeIds.map(id => `<@${id}>`).join(', ')}.` : '')
                    )
                    .setColor(COLOR)
                    .setFooter({ text: 'Kavià Café — Alliance Program' })
                    .setTimestamp()],
                allowedMentions: { users: newIds }
            }).catch(() => {});
        }
    }

    req.assigned.push(...newIds);
    req.replaced.push(...removeIds);
    req.status = req.assigned.length >= req.count ? 'assigned' : 'partial';
    await req.save();
    await refreshStaffMessage(client, req);

    await dmUser(client, req.requesterId, {
        embeds: [new EmbedBuilder()
            .setTitle('✅ Your Rep Request Was Filled!')
            .setDescription(
                `${newIds.map(id => `<@${id}>`).join(' and ')} ${newIds.length > 1 ? 'have' : 'has'} been assigned as your Kavià rep${newIds.length > 1 ? 's' : ''} for **${req.groupName}**. ` +
                'They\'ll reach out and join your server soon. 💜' +
                (req.status === 'partial' ? `\n\n(${req.count - req.assigned.length} more still to be assigned.)` : '')
            )
            .setColor(0x2ECC71)
            .setFooter({ text: 'Kavià Café — Alliance Program' })
            .setTimestamp()]
    });

    await teamLog(client, req, `✅ Kavià Rep Assigned — ${req.groupName}`,
        `${newIds.map(id => `<@${id}>`).join(', ')} assigned by ${staffUser}` +
        (removeIds.length ? `\nReplacing ${removeIds.map(id => `<@${id}>`).join(', ')}` : '') +
        (req.reason ? `\n**Reason:** ${clip(req.reason, 500)}` : ''), 0x2ECC71);

    return { ok: true, text: `✅ Assigned ${newIds.map(id => `<@${id}>`).join(', ')} to **${req.groupName}**.${notes.length ? '\n' + notes.join('\n') : ''}` };
}

// ── Staff: moving team (same as /alliance-edit team:) ────────

async function doMoveTeam(client, req, newTeam, staffUser) {
    const guild = await getAllianceGuild(client);
    const alliance = await Alliance.findOne({ groupName: req.groupName }).catch(() => null);
    if (!alliance) return '❌ This alliance isn\'t in the bot.';
    const oldTeam = alliance.team;
    if (oldTeam === newTeam) return `ℹ️ **${alliance.groupName}** is already on Team ${newTeam}.`;

    const oldTeamRoleId = oldTeam ? TEAM_ROLE_MAP[oldTeam] : null;
    const newTeamRoleId = TEAM_ROLE_MAP[newTeam];

    if (alliance.welcomeChannelId) {
        const ch = await client.channels.fetch(alliance.welcomeChannelId).catch(() => null);
        if (ch) await ch.setParent(TEAM_CATEGORY_MAP[newTeam], { lockPermissions: false }).catch(console.error);
    }

    const all = await Alliance.find({}).lean().catch(() => []);
    for (const repId of alliance.theirRepIds || []) {
        const member = await guild?.members.fetch(repId).catch(() => null);
        if (!member) continue;
        if (oldTeamRoleId && member.roles.cache.has(oldTeamRoleId)) {
            const stillInOldTeam = all.some(a => a.groupName !== alliance.groupName && a.team === oldTeam && (a.theirRepIds || []).includes(repId));
            if (!stillInOldTeam) await member.roles.remove(oldTeamRoleId).catch(console.error);
        }
        if (newTeamRoleId && !member.roles.cache.has(newTeamRoleId)) await member.roles.add(newTeamRoleId).catch(console.error);
    }

    alliance.team = newTeam;
    alliance.markModified('team');
    await alliance.save();

    const embed = new EmbedBuilder()
        .setTitle(`🔀 Alliance Moved — ${alliance.groupName}`)
        .setDescription(`Moved from ${oldTeam ? `Team ${oldTeam}` : 'no team'} to **Team ${newTeam}** by ${staffUser} (from a rep request).`)
        .setColor(0x3498DB)
        .setTimestamp();
    if (oldTeam) await postTeamLog(client, oldTeam, alliance.groupName, embed).catch(() => {});
    await postTeamLog(client, newTeam, alliance.groupName, embed).catch(() => {});

    // A team change request is finished once the alliance is moved
    if (req.type === 'team') {
        req.status = 'moved';
        req.movedTo = newTeam;
        await req.save();
        await dmUser(client, req.requesterId, {
            embeds: [new EmbedBuilder()
                .setTitle('✅ Team Change Done!')
                .setDescription(`**${alliance.groupName}** has been moved to **Team ${newTeam}**. 💜`)
                .setColor(0x2ECC71)
                .setFooter({ text: 'Kavià Café — Alliance Program' })
                .setTimestamp()]
        });
    }

    await refreshStaffMessage(client, req);
    return `✅ Moved **${alliance.groupName}** to **Team ${newTeam}**. Their channel moved and their reps' team roles were updated.`;
}

// ── Interaction router (everything with an rr_ id) ───────────

async function handleInteraction(interaction, client) {
    cachedClient = client;
    const id = interaction.customId;
    const uid = interaction.user.id;

    // ── Panel buttons ──
    if (id === 'rr_new' || id === 'rr_replace' || id === 'rr_team') {
        return startRequest(interaction, { rr_new: 'new', rr_replace: 'replace', rr_team: 'team' }[id]);
    }

    // ── Requester picked which alliance ──
    if (id.startsWith('rr_pick_')) {
        const type = id.replace('rr_pick_', '');
        const draft = requestDrafts.get(uid);
        const chosen = draft?.alliances?.[Number(interaction.values[0])];
        if (!chosen) return interaction.update({ content: '⏳ This form expired — please press the button in the channel again.', embeds: [], components: [] });
        draft.chosen = chosen;
        return interaction.update({ content: '', ...confirmLinksMessage(type, chosen) });
    }

    // ── Requester: "links are good" / "update links" / unregistered form → open a form right away ──
    if (id.startsWith('rr_go_') || id.startsWith('rr_edit_') || id === 'rr_form_new') {
        const draft = requestDrafts.get(uid);
        if (!draft) return interaction.reply({ content: '⏳ This form expired — please press the button in the channel again.', ephemeral: true });

        if (id === 'rr_form_new') {
            const modal = new ModalBuilder().setCustomId('rr_m_form').setTitle('Request a New Rep');
            modal.addComponents(
                new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('name').setLabel('Alliance / group name').setStyle(TextInputStyle.Short).setMaxLength(100).setRequired(true)),
                linkInput('discord', 'Discord invite link'),
                linkInput('roblox', 'Roblox group link'),
                linkInput('alliance', 'Alliance server link'),
                countInput()
            );
            return interaction.showModal(modal);
        }

        const type = id.startsWith('rr_go_') ? id.replace('rr_go_', '') : id.replace('rr_edit_', '');
        const a = draft.chosen;
        if (!a) return interaction.reply({ content: '⏳ This form expired — please press the button in the channel again.', ephemeral: true });
        if (type === 'team') {
            const modal = new ModalBuilder().setCustomId('rr_m_go_team').setTitle(clip(`Team Change — ${a.groupName}`, 45));
            modal.addComponents(
                new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('reason').setLabel('Why would you like to change teams?')
                    .setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(true)),
                new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('preferred').setLabel('Preferred team (1-5, optional)')
                    .setStyle(TextInputStyle.Short).setMaxLength(20).setRequired(false)));
            return interaction.showModal(modal);
        }
        const editing = id.startsWith('rr_edit_');
        const modal = new ModalBuilder()
            .setCustomId(`rr_m_${editing ? 'edit' : 'go'}_${type}`)
            .setTitle(clip(`${type === 'replace' ? 'Replace a Rep' : 'New Rep'} — ${a.groupName}`, 45));
        const rows = [];
        if (editing) {
            rows.push(linkInput('discord', 'Discord invite link', a.discordLink),
                linkInput('roblox', 'Roblox group link', a.robloxLink),
                linkInput('alliance', 'Alliance server link', a.allianceServerLink));
        }
        rows.push(countInput());
        if (type === 'replace') rows.push(reasonInput());
        modal.addComponents(...rows);
        return interaction.showModal(modal);
    }

    // ── Requester submitted a form ──
    if (id.startsWith('rr_m_')) {
        await interaction.deferReply({ ephemeral: true });
        const draft = requestDrafts.get(uid);
        if (id === 'rr_m_go_team') {
            const a = draft?.chosen;
            if (!a) return interaction.editReply('⏳ This form expired — please press the button in the channel again.');
            const preferred = interaction.fields.getTextInputValue('preferred')?.trim();
            const result = await createRequest(client, {
                type: 'team', groupName: a.groupName, registered: true, requesterId: uid, count: 1,
                discordLink: linkOrNA(a.discordLink), robloxLink: linkOrNA(a.robloxLink), allianceLink: linkOrNA(a.allianceServerLink),
                reason: interaction.fields.getTextInputValue('reason').trim() + (preferred ? `\n**Preferred team:** ${preferred}` : '')
            });
            if (!result.ok) return interaction.editReply(`❌ ${result.error}`);
            requestDrafts.delete(uid);
            return interaction.editReply(`✅ Your team change request for **${a.groupName}** was sent to Kavià staff! We'll DM you once it's handled. 💜`);
        }
        const count = Number(interaction.fields.getTextInputValue('count').trim());
        if (count !== 1 && count !== 2) return interaction.editReply('❌ Please enter **1** or **2** for how many reps you need, and try again.');

        let data;
        if (id === 'rr_m_form') {
            data = {
                type: 'new',
                groupName: interaction.fields.getTextInputValue('name').trim(),
                registered: false,
                discordLink: linkOrNA(interaction.fields.getTextInputValue('discord')),
                robloxLink: linkOrNA(interaction.fields.getTextInputValue('roblox')),
                allianceLink: linkOrNA(interaction.fields.getTextInputValue('alliance'))
            };
        } else {
            const editing = id.startsWith('rr_m_edit_');
            const type = id.replace(editing ? 'rr_m_edit_' : 'rr_m_go_', '');
            const a = draft?.chosen;
            if (!a) return interaction.editReply('⏳ This form expired — please press the button in the channel again.');
            data = {
                type,
                groupName: a.groupName,
                registered: true,
                discordLink: editing ? linkOrNA(interaction.fields.getTextInputValue('discord')) : linkOrNA(a.discordLink),
                robloxLink: editing ? linkOrNA(interaction.fields.getTextInputValue('roblox')) : linkOrNA(a.robloxLink),
                allianceLink: editing ? linkOrNA(interaction.fields.getTextInputValue('alliance')) : linkOrNA(a.allianceServerLink),
                reason: type === 'replace' ? interaction.fields.getTextInputValue('reason').trim() : null
            };
            // Save updated links to the alliance too
            if (editing) {
                await Alliance.updateOne({ groupName: a.groupName }, {
                    discordLink: data.discordLink, robloxLink: data.robloxLink, allianceServerLink: data.allianceLink
                }).catch(() => {});
            }
        }

        const result = await createRequest(client, { ...data, count, requesterId: uid });
        if (!result.ok) return interaction.editReply(`❌ ${result.error}`);
        requestDrafts.delete(uid);
        return interaction.editReply(`✅ Your request for **${data.groupName}** was sent to Kavià staff! We'll DM you as soon as a rep is assigned. 💜`);
    }

    // ── Requester replying to "More Info" (from their DMs) ──
    if (id.startsWith('rr_r_reply_')) {
        const reqId = id.replace('rr_r_reply_', '');
        const modal = new ModalBuilder().setCustomId(`rr_r_replym_${reqId}`).setTitle('Reply to Kavià Staff');
        modal.addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('answer').setLabel('Your answer').setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(true)));
        return interaction.showModal(modal);
    }
    if (id.startsWith('rr_r_replym_')) {
        await interaction.deferReply({ ephemeral: true });
        const req = await RepRequest.findById(id.replace('rr_r_replym_', '')).catch(() => null);
        if (!req || req.requesterId !== uid) return interaction.editReply('❌ This request couldn\'t be found.');
        const q = [...req.qa].reverse().find(x => !x.answer) || req.qa[req.qa.length - 1];
        if (!q) return interaction.editReply('❌ There\'s no question to answer.');
        q.answer = interaction.fields.getTextInputValue('answer').trim();
        q.answeredAt = new Date();
        req.markModified('qa');
        await req.save();
        const staffMsg = await refreshStaffMessage(client, req);
        if (staffMsg) {
            await staffMsg.reply({
                content: `<@${q.askedBy}> 💬 **${req.groupName}** answered your question:\n> ${clip(q.answer, 1500)}`,
                allowedMentions: { users: [q.askedBy] }
            }).catch(() => {});
        }
        return interaction.editReply('✅ Thanks! Your answer was sent to Kavià staff.');
    }

    // ── Staff buttons ──
    if (!id.startsWith('rr_s_')) return;
    const staffMember = interaction.member || await (await getAllianceGuild(client))?.members.fetch(uid).catch(() => null);
    if (!isStaff(staffMember)) {
        return interaction.reply({ content: '❌ Only Kavià staff can handle rep requests.', ephemeral: true });
    }

    // Decline / More Info open a form straight away (must be instant)
    if (id.startsWith('rr_s_decline_')) {
        const modal = new ModalBuilder().setCustomId(`rr_s_declinem_${id.replace('rr_s_decline_', '')}`).setTitle('Decline Rep Request');
        modal.addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('reason').setLabel('Reason (sent to the alliance)').setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(true)));
        return interaction.showModal(modal);
    }
    if (id.startsWith('rr_s_info_')) {
        const modal = new ModalBuilder().setCustomId(`rr_s_infom_${id.replace('rr_s_info_', '')}`).setTitle('Ask for More Information');
        modal.addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('question').setLabel('What do you need to know?').setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(true)));
        return interaction.showModal(modal);
    }

    // Everything below needs the request
    const prefixes = ['rr_s_declinem_', 'rr_s_infom_', 'rr_s_assign_', 'rr_s_pick_', 'rr_s_old_', 'rr_s_confirm_', 'rr_s_move_', 'rr_s_team_'];
    const prefix = prefixes.find(p => id.startsWith(p));
    if (!prefix) return;
    const reqId = id.replace(prefix, '');
    const isModal = interaction.isModalSubmit();
    const req = await RepRequest.findById(reqId).catch(() => null);
    if (!req) {
        return interaction.reply({ content: '❌ This request couldn\'t be found.', ephemeral: true });
    }
    if (isClosed(req.status) && !['rr_s_pick_', 'rr_s_old_'].includes(prefix)) {
        return interaction.reply({ content: `ℹ️ This request is already ${{ assigned: 'filled', declined: 'declined', moved: 'done' }[req.status]}.`, ephemeral: true });
    }

    if (prefix === 'rr_s_declinem_') {
        await interaction.deferReply({ ephemeral: true });
        req.status = 'declined';
        req.declinedBy = uid;
        req.declineReason = interaction.fields.getTextInputValue('reason').trim();
        await req.save();
        await refreshStaffMessage(client, req);
        const sent = await dmUser(client, req.requesterId, {
            embeds: [new EmbedBuilder()
                .setTitle('❌ Rep Request Declined')
                .setDescription(`Your ${requestLabel(req.type)} request for **${req.groupName}** was declined.\n\n**Reason:** ${clip(req.declineReason, 1500)}\n\nIf you have questions, please reach out to Kavià leadership.`)
                .setColor(0xE74C3C)
                .setFooter({ text: 'Kavià Café — Alliance Program' })
                .setTimestamp()]
        });
        await teamLog(client, req, `❌ Rep Request Declined — ${req.groupName}`, `Declined by <@${uid}>\n**Reason:** ${clip(req.declineReason, 900)}`, 0xE74C3C);
        return interaction.editReply(`✅ Declined.${sent ? ' The alliance was told why.' : ' ⚠️ Couldn\'t DM the requester (DMs closed).'}`);
    }

    if (prefix === 'rr_s_infom_') {
        await interaction.deferReply({ ephemeral: true });
        const question = interaction.fields.getTextInputValue('question').trim();
        req.qa.push({ askedBy: uid, question, askedAt: new Date() });
        await req.save();
        await refreshStaffMessage(client, req);
        const sent = await dmUser(client, req.requesterId, {
            embeds: [new EmbedBuilder()
                .setTitle('❓ Kavià Staff Need a Bit More Info')
                .setDescription(`About your ${requestLabel(req.type)} request for **${req.groupName}**:\n\n> ${clip(question, 1500)}\n\nPress **💬 Reply** below to answer.`)
                .setColor(0xF1C40F)
                .setFooter({ text: 'Kavià Café — Alliance Program' })
                .setTimestamp()],
            components: [new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`rr_r_reply_${req._id}`).setLabel('💬 Reply').setStyle(ButtonStyle.Primary))]
        });
        return interaction.editReply(sent
            ? '✅ Question sent! Their answer will show on the request, and you\'ll be pinged.'
            : '⚠️ Couldn\'t DM the requester (DMs closed). Your question is saved on the request — ask them another way.');
    }

    if (prefix === 'rr_s_assign_') {
        await interaction.deferReply({ ephemeral: true });
        const alliance = req.registered ? await Alliance.findOne({ groupName: req.groupName }).lean().catch(() => null) : null;
        assignDrafts.set(`${uid}:${reqId}`, { newIds: [], removeIds: [] });
        return interaction.editReply(await assignMessage(req, alliance, null));
    }

    if (prefix === 'rr_s_pick_' || prefix === 'rr_s_old_') {
        const key = `${uid}:${reqId}`;
        const draft = assignDrafts.get(key) || { newIds: [], removeIds: [] };
        if (prefix === 'rr_s_pick_') draft.newIds = interaction.values.filter(v => !interaction.users?.get(v)?.bot);
        else draft.removeIds = interaction.values.filter(v => v !== '__none__');
        assignDrafts.set(key, draft);
        const alliance = req.registered ? await Alliance.findOne({ groupName: req.groupName }).lean().catch(() => null) : null;
        return interaction.update(await assignMessage(req, alliance, draft));
    }

    if (prefix === 'rr_s_confirm_') {
        const key = `${uid}:${reqId}`;
        const draft = assignDrafts.get(key);
        if (!draft?.newIds?.length) return interaction.reply({ content: '❌ Pick the new rep first.', ephemeral: true });
        await interaction.update({ content: '⏳ Assigning…', components: [] });
        const result = await doAssign(client, req, draft.newIds, draft.removeIds, interaction.user);
        assignDrafts.delete(key);
        return interaction.editReply({ content: result.text });
    }

    if (prefix === 'rr_s_move_') {
        await interaction.deferReply({ ephemeral: true });
        const alliance = await Alliance.findOne({ groupName: req.groupName }).lean().catch(() => null);
        if (!alliance) return interaction.editReply('❌ This alliance isn\'t in the bot, so it has no team to move.');
        const options = [1, 2, 3, 4, 5].filter(t => t !== alliance.team).map(t => ({ label: `Team ${t}`, value: String(t) }));
        return interaction.editReply({
            content: `**${alliance.groupName}** is on ${alliance.team ? `Team ${alliance.team}` : 'no team'}. Move it to:`,
            components: [new ActionRowBuilder().addComponents(
                new StringSelectMenuBuilder().setCustomId(`rr_s_team_${reqId}`).setPlaceholder('Pick a team').addOptions(options))]
        });
    }

    if (prefix === 'rr_s_team_') {
        await interaction.update({ content: '⏳ Moving…', components: [] });
        const text = await doMoveTeam(client, req, Number(interaction.values[0]), interaction.user);
        return interaction.editReply({ content: text });
    }
}

// ══════════════════════════════════════════════════════════════

module.exports = {
    data: new SlashCommandBuilder()
        .setName('rep-request')
        .setDescription('Request a Kavià rep for an alliance, or post the request panel')
        .addSubcommand(sub => sub
            .setName('manual')
            .setDescription('Send a rep request to staff on behalf of an alliance')
            .addIntegerOption(o => o.setName('number').setDescription('Number of reps requested').setRequired(true)
                .addChoices({ name: '1', value: 1 }, { name: '2', value: 2 }))
            .addStringOption(o => o.setName('alliance').setDescription('Alliance name (pick from the list, or type a new one)').setRequired(true).setAutocomplete(true))
            .addStringOption(o => o.setName('discordlink').setDescription('Discord link (leave blank to use the saved one)'))
            .addStringOption(o => o.setName('robloxlink').setDescription('Roblox link (leave blank to use the saved one)'))
            .addStringOption(o => o.setName('alliancelink').setDescription('Alliance server link (leave blank to use the saved one)')))
        .addSubcommand(sub => sub
            .setName('panel')
            .setDescription('Post the "Request a Kavià Rep" panel in this channel')),

    async autocomplete(interaction) {
        const focused = interaction.options.getFocused().toLowerCase();
        const all = await Alliance.find({}, { groupName: 1 }).lean().catch(() => []);
        await interaction.respond(all
            .filter(a => a.groupName.toLowerCase().includes(focused))
            .slice(0, 25)
            .map(a => ({ name: clip(a.groupName, 100), value: clip(a.groupName, 100) }))).catch(() => {});
    },

    async execute(interaction, client) {
        cachedClient = client;
        if (!isStaff(interaction.member)) {
            return interaction.reply({ content: '❌ Only Kavià staff can use this command. Alliances can use the buttons in #request-a-rep.', ephemeral: true });
        }

        if (interaction.options.getSubcommand() === 'panel') {
            await interaction.deferReply({ ephemeral: true });
            await interaction.channel.send(panelMessage());
            return interaction.editReply('✅ Panel posted.');
        }

        // manual
        await interaction.deferReply({ ephemeral: true });
        const name = interaction.options.getString('alliance').trim();
        const alliance = await Alliance.findOne({ groupName: name }).lean().catch(() => null);
        const result = await createRequest(client, {
            type: 'new',
            groupName: alliance?.groupName || name,
            registered: !!alliance,
            requesterId: interaction.user.id,
            count: interaction.options.getInteger('number'),
            discordLink: linkOrNA(interaction.options.getString('discordlink') || alliance?.discordLink),
            robloxLink: linkOrNA(interaction.options.getString('robloxlink') || alliance?.robloxLink),
            allianceLink: linkOrNA(interaction.options.getString('alliancelink') || alliance?.allianceServerLink)
        });
        return interaction.editReply(result.ok ? '✅ Rep request sent to staff!' : `❌ ${result.error}`);
    },

    handleInteraction,
    ensurePanel
};
