const {
    SlashCommandBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    PermissionFlagsBits
} = require('discord.js');
const { RobloxGroupBlacklist } = require('../db');
const axios = require('axios');

const ALLOWED_ROLE_ID   = '1485100238715883720';
const LOG_CHANNEL_ID    = '1462580398935642144';
const ALLIANCE_GUILD_ID = '1385081586285940796';

// ── Helpers ─────────────────────────────────────────────────────────────────

async function fetchGroupName(groupId) {
    try {
        const res = await axios.get(`https://groups.roblox.com/v1/groups/${groupId}`);
        return res.data?.name || 'Unknown';
    } catch {
        return 'Unknown';
    }
}

async function sendLog(client, embed) {
    try {
        const ch = await client.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
        if (ch) await ch.send({ embeds: [embed] });
    } catch {}
}

// ── Module exports ───────────────────────────────────────────────────────────

module.exports = {
    data: new SlashCommandBuilder()
        .setName('roblox-group-blacklist')
        .setDescription('Manage the Roblox group blacklist')
        .addSubcommand(sub => sub
            .setName('add')
            .setDescription('Blacklist a Roblox group'))
        .addSubcommand(sub => sub
            .setName('remove')
            .setDescription('Remove a Roblox group from the blacklist')
            .addStringOption(opt => opt
                .setName('group_id')
                .setDescription('Roblox group ID to remove')
                .setRequired(true)))
        .addSubcommand(sub => sub
            .setName('list')
            .setDescription('View all currently blacklisted Roblox groups')),

    async execute(interaction, client) {
        // Staff-only
        const member = interaction.member;
        if (!member.roles.cache.has(ALLOWED_ROLE_ID) && !member.permissions.has(PermissionFlagsBits.Administrator)) {
            return interaction.reply({ content: '❌ You do not have permission to use this command.', ephemeral: true });
        }

        const sub = interaction.options.getSubcommand();

        // ── /roblox-group-blacklist add ──────────────────────────────────────
        if (sub === 'add') {
            // Step 1: ask for group ID via modal
            const modal = new ModalBuilder()
                .setCustomId('rgb_add_modal')
                .setTitle('Blacklist Roblox Group');

            modal.addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('rgb_group_id')
                        .setLabel('Roblox Group ID')
                        .setStyle(TextInputStyle.Short)
                        .setPlaceholder('e.g. 123456')
                        .setRequired(true)
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('rgb_reason')
                        .setLabel('Reason for blacklisting')
                        .setStyle(TextInputStyle.Paragraph)
                        .setPlaceholder('Why is this group being blacklisted?')
                        .setRequired(true)
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('rgb_expires')
                        .setLabel('Expiry date (leave blank = permanent)')
                        .setStyle(TextInputStyle.Short)
                        .setPlaceholder('YYYY-MM-DD  or leave blank')
                        .setRequired(false)
                )
            );

            return interaction.showModal(modal);
        }

        // ── /roblox-group-blacklist remove ───────────────────────────────────
        if (sub === 'remove') {
            await interaction.deferReply({ ephemeral: true });

            const rawId = interaction.options.getString('group_id').trim();
            const groupId = parseInt(rawId, 10);
            if (isNaN(groupId)) {
                return interaction.editReply({ content: '❌ Invalid group ID — must be a number.' });
            }

            const existing = await RobloxGroupBlacklist.findOne({ groupId }).catch(() => null);
            if (!existing) {
                return interaction.editReply({ content: `❌ Group ID **${groupId}** is not on the blacklist.` });
            }

            await RobloxGroupBlacklist.deleteOne({ groupId }).catch(() => {});

            await sendLog(client, new EmbedBuilder()
                .setTitle('🔓 Roblox Group Removed from Blacklist')
                .addFields(
                    { name: 'Group', value: `${existing.groupName} (ID: ${groupId})`, inline: true },
                    { name: 'Removed By', value: interaction.user.tag, inline: true },
                    { name: 'Original Reason', value: existing.reason, inline: false }
                )
                .setColor('Green')
                .setFooter({ text: 'Kavià Café — Roblox Group Blacklist' })
                .setTimestamp()
            );

            return interaction.editReply({
                embeds: [new EmbedBuilder()
                    .setTitle('✅ Group Removed from Blacklist')
                    .setDescription(`**${existing.groupName}** (ID: \`${groupId}\`) has been removed from the blacklist.`)
                    .setColor('Green')
                    .setFooter({ text: 'Kavià Café — Roblox Group Blacklist' })
                    .setTimestamp()]
            });
        }

        // ── /roblox-group-blacklist list ─────────────────────────────────────
        if (sub === 'list') {
            await interaction.deferReply({ ephemeral: true });

            const entries = await RobloxGroupBlacklist.find({}).sort({ addedAt: -1 }).catch(() => []);

            if (!entries.length) {
                return interaction.editReply({
                    embeds: [new EmbedBuilder()
                        .setTitle('📋 Roblox Group Blacklist')
                        .setDescription('No groups are currently blacklisted.')
                        .setColor('Grey')
                        .setTimestamp()]
                });
            }

            const now = Date.now();
            const lines = entries.map((e, i) => {
                const expired = e.expiresAt && e.expiresAt.getTime() < now;
                const expiry = e.expiresAt
                    ? (expired ? `~~${e.expiresAt.toDateString()}~~ (expired)` : e.expiresAt.toDateString())
                    : 'Permanent';
                return `**${i + 1}. ${e.groupName}** — ID \`${e.groupId}\`\n` +
                       `> Reason: ${e.reason}\n` +
                       `> Added by ${e.addedBy} on ${new Date(e.addedAt).toDateString()} · Expires: ${expiry}\n` +
                       `> Watched members: ${e.watchedUsers.length}`;
            });

            // Split into chunks if needed (Discord embed description limit 4096)
            const chunks = [];
            let current = '';
            for (const line of lines) {
                if ((current + '\n\n' + line).length > 3900) {
                    chunks.push(current);
                    current = line;
                } else {
                    current = current ? current + '\n\n' + line : line;
                }
            }
            if (current) chunks.push(current);

            const embeds = chunks.map((chunk, i) => new EmbedBuilder()
                .setTitle(i === 0 ? `🚫 Roblox Group Blacklist (${entries.length} group${entries.length !== 1 ? 's' : ''})` : '​')
                .setDescription(chunk)
                .setColor('Red')
                .setFooter({ text: 'Kavià Café — Roblox Group Blacklist' })
                .setTimestamp()
            );

            return interaction.editReply({ embeds });
        }
    },

    // ── Modal handler — called from index.js interactionCreate ───────────────
    async handleModal(interaction, client) {
        if (!interaction.customId.startsWith('rgb_add_modal')) return;

        await interaction.deferReply({ ephemeral: true });

        const rawId  = interaction.fields.getTextInputValue('rgb_group_id').trim();
        const reason = interaction.fields.getTextInputValue('rgb_reason').trim();
        const expRaw = interaction.fields.getTextInputValue('rgb_expires')?.trim();

        const groupId = parseInt(rawId, 10);
        if (isNaN(groupId) || groupId <= 0) {
            return interaction.editReply({ content: '❌ Invalid group ID — must be a positive number.' });
        }

        // Parse optional expiry date
        let expiresAt = null;
        if (expRaw) {
            const parsed = new Date(expRaw);
            if (isNaN(parsed.getTime())) {
                return interaction.editReply({ content: '❌ Invalid expiry date — use YYYY-MM-DD format, or leave blank for permanent.' });
            }
            if (parsed.getTime() <= Date.now()) {
                return interaction.editReply({ content: '❌ Expiry date must be in the future.' });
            }
            expiresAt = parsed;
        }

        // Check if already blacklisted
        const existing = await RobloxGroupBlacklist.findOne({ groupId }).catch(() => null);
        if (existing) {
            return interaction.editReply({
                content: `❌ Group ID **${groupId}** (**${existing.groupName}**) is already on the blacklist.`
            });
        }

        // Fetch group name from Roblox API
        const groupName = await fetchGroupName(groupId);

        // Save to DB
        await RobloxGroupBlacklist.create({
            groupId,
            groupName,
            reason,
            addedBy: interaction.user.tag,
            expiresAt,
            watchedUsers: []
        });

        const expiryStr = expiresAt ? expiresAt.toDateString() : 'Permanent';

        await sendLog(client, new EmbedBuilder()
            .setTitle('🚫 Roblox Group Added to Blacklist')
            .addFields(
                { name: 'Group', value: `${groupName} (ID: ${groupId})`, inline: true },
                { name: 'Added By', value: interaction.user.tag, inline: true },
                { name: 'Expires', value: expiryStr, inline: true },
                { name: 'Reason', value: reason, inline: false }
            )
            .setColor('Red')
            .setFooter({ text: 'Kavià Café — Roblox Group Blacklist' })
            .setTimestamp()
        );

        return interaction.editReply({
            embeds: [new EmbedBuilder()
                .setTitle('✅ Group Blacklisted')
                .setDescription(
                    `**${groupName}** (ID: \`${groupId}\`) has been added to the Roblox group blacklist.\n\n` +
                    `**Reason:** ${reason}\n` +
                    `**Expires:** ${expiryStr}\n\n` +
                    `Any user in this group who attempts verification will be kicked automatically.`
                )
                .setColor('Red')
                .setFooter({ text: 'Kavià Café — Roblox Group Blacklist' })
                .setTimestamp()]
        });
    }
};
