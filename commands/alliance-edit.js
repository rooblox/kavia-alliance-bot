const { SlashCommandBuilder, ChannelType, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { findAlliance, saveAlliance, loadAlliances } = require('../utils/allianceStorage');
const { refreshAllianceList } = require('../utils/refreshAllianceList');
const { postTeamLog } = require('../utils/teamLog');

const ALLIED_REPS_ROLE_ID = '1417866883750957188';

const TEAM_ROLE_MAP = {
    1: '1536084366080610414',
    2: '1536084453234053221',
    3: '1536084519650598944',
    4: '1536084475669254305',
    5: '1536084576043147385'
};

const TEAM_CATEGORY_MAP = {
    1: '1451290397086060705',
    2: '1451292986557337761',
    3: '1451294316000579848',
    4: '1536082175475195976',
    5: '1536082236653178910'
};

// Put a new rep into slot 1 or 2 without touching the other slot.
// Any extra reps beyond 2 (e.g. added through verification) are kept.
function applyRepSlots(oldIds, slot1Id, slot2Id) {
    const slots = [oldIds[0] || null, oldIds[1] || null];
    if (slot1Id) slots[0] = slot1Id;
    if (slot2Id) slots[1] = slot2Id;
    if (slots[0] && slots[0] === slots[1]) slots[1] = null; // same person in both slots
    const extras = oldIds.slice(2).filter(id => !slots.includes(id));
    return [...slots.filter(Boolean), ...extras];
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('alliance-edit')
        .setDescription('Edit an existing alliance')
        .addStringOption(option =>
            option.setName('group_name')
                .setDescription('The alliance group name to edit')
                .setRequired(true)
                .setAutocomplete(true))
        .addUserOption(option =>
            option.setName('their_rep_1')
                .setDescription('Update their first rep'))
        .addUserOption(option =>
            option.setName('their_rep_2')
                .setDescription('Update their second rep'))
        .addUserOption(option =>
            option.setName('our_rep_1')
                .setDescription('Update our first rep'))
        .addUserOption(option =>
            option.setName('our_rep_2')
                .setDescription('Update our second rep'))
        .addRoleOption(option =>
            option.setName('rep_role')
                .setDescription('Set the existing role for their reps'))
        .addRoleOption(option =>
            option.setName('our_rep_role')
                .setDescription('Set the existing role for our reps'))
        .addChannelOption(option =>
            option.setName('welcome_channel')
                .setDescription('Set or update the alliance channel')
                .addChannelTypes(ChannelType.GuildText))
        .addStringOption(option =>
            option.setName('discord_link')
                .setDescription('Updated Discord link'))
        .addStringOption(option =>
            option.setName('roblox_link')
                .setDescription('Updated Roblox link'))
        .addStringOption(option =>
            option.setName('alliance_server_link')
                .setDescription('Updated alliance server link (team members only)'))
        .addStringOption(option =>
            option.setName('group_name_new')
                .setDescription('Rename the alliance'))
        .addIntegerOption(option =>
            option.setName('team')
                .setDescription('Move alliance to a different team')
                .addChoices(
                    { name: 'Team 1', value: 1 },
                    { name: 'Team 2', value: 2 },
                    { name: 'Team 3', value: 3 },
                    { name: 'Team 4', value: 4 },
                    { name: 'Team 5', value: 5 }
                )),

    async autocomplete(interaction) {
        const focusedValue = interaction.options.getFocused().toLowerCase();
        const alliances = await loadAlliances().catch(() => []);
        const filtered = alliances
            .filter(a => a.groupName.toLowerCase().includes(focusedValue))
            .slice(0, 25)
            .map(a => ({ name: a.groupName, value: a.groupName }));
        await interaction.respond(filtered);
    },

    async execute(interaction, client) {
        await interaction.deferReply({ ephemeral: true });

        try {
            const groupName = interaction.options.getString('group_name');
            const theirRep1 = interaction.options.getMember('their_rep_1');
            const theirRep2 = interaction.options.getMember('their_rep_2');
            const ourRep1 = interaction.options.getMember('our_rep_1');
            const ourRep2 = interaction.options.getMember('our_rep_2');
            const repRole = interaction.options.getRole('rep_role');
            const ourRepRole = interaction.options.getRole('our_rep_role');
            const welcomeChannel = interaction.options.getChannel('welcome_channel');
            const discordLink = interaction.options.getString('discord_link');
            const robloxLink = interaction.options.getString('roblox_link');
            const allianceServerLink = interaction.options.getString('alliance_server_link');
            const newGroupName = interaction.options.getString('group_name_new');
            const newTeam = interaction.options.getInteger('team');

            const alliance = await findAlliance(groupName);
            if (!alliance) return await interaction.editReply(`❌ Alliance **${groupName}** not found.`);

            const guild = interaction.guild;

            // ── Update rep roles if provided ──
            if (repRole) {
                alliance.repRoleId = repRole.id;
                alliance.markModified('repRoleId');
            }
            if (ourRepRole) {
                alliance.ourRepRoleId = ourRepRole.id;
                alliance.markModified('ourRepRoleId');
            }

            // ── Update welcome channel ──
            if (welcomeChannel) {
                alliance.welcomeChannelId = welcomeChannel.id;
                alliance.markModified('welcomeChannelId');
            }

            // ── Update their reps ──
            // Each option only replaces its own slot: setting rep 2 keeps rep 1, and vice versa.
            let removedTheirRepIds = [];
            if (theirRep1 || theirRep2) {
                const oldTheirRepIds = [...(alliance.theirRepIds || [])];
                const newTheirRepIds = applyRepSlots(oldTheirRepIds, theirRep1?.id, theirRep2?.id);
                removedTheirRepIds = oldTheirRepIds.filter(id => !newTheirRepIds.includes(id));
                const addedTheirRepIds = newTheirRepIds.filter(id => !oldTheirRepIds.includes(id));

                // Strip roles only from reps who were actually replaced
                const allAlliances = removedTheirRepIds.length ? await loadAlliances().catch(() => []) : [];
                for (const repId of removedTheirRepIds) {
                    const member = await guild.members.fetch(repId).catch(() => null);
                    if (!member) continue;
                    if (alliance.repRoleId) await member.roles.remove(alliance.repRoleId).catch(console.error);
                    // Keep Allied Reps if they still represent another alliance
                    const repElsewhere = allAlliances.some(a =>
                        a.groupName !== alliance.groupName && (a.theirRepIds || []).includes(repId));
                    if (!repElsewhere) await member.roles.remove(ALLIED_REPS_ROLE_ID).catch(console.error);
                }

                // Give roles to new reps
                for (const repId of addedTheirRepIds) {
                    const member = [theirRep1, theirRep2].find(m => m?.id === repId)
                        || await guild.members.fetch(repId).catch(() => null);
                    if (!member) continue;
                    if (alliance.repRoleId) await member.roles.add(alliance.repRoleId).catch(console.error);
                    await member.roles.add(ALLIED_REPS_ROLE_ID).catch(console.error);
                }

                alliance.theirRepIds = newTheirRepIds;
                alliance.theirReps = newTheirRepIds.map(id => `<@${id}>`).join(' ') || 'N/A';
                alliance.markModified('theirRepIds');
                alliance.markModified('theirReps');
            }

            // ── Update our reps ── (same slot rule)
            if (ourRep1 || ourRep2) {
                const oldOurRepIds = [...(alliance.ourRepIds || [])];
                const newOurRepIds = applyRepSlots(oldOurRepIds, ourRep1?.id, ourRep2?.id);
                const removedOurRepIds = oldOurRepIds.filter(id => !newOurRepIds.includes(id));
                const addedOurRepIds = newOurRepIds.filter(id => !oldOurRepIds.includes(id));

                if (alliance.ourRepRoleId) {
                    for (const repId of removedOurRepIds) {
                        const member = await guild.members.fetch(repId).catch(() => null);
                        if (member) await member.roles.remove(alliance.ourRepRoleId).catch(console.error);
                    }
                    for (const repId of addedOurRepIds) {
                        const member = [ourRep1, ourRep2].find(m => m?.id === repId)
                            || await guild.members.fetch(repId).catch(() => null);
                        if (member) await member.roles.add(alliance.ourRepRoleId).catch(console.error);
                    }
                }

                alliance.ourRepIds = newOurRepIds;
                alliance.ourReps = newOurRepIds.map(id => `<@${id}>`).join(' ') || 'N/A';
                alliance.markModified('ourRepIds');
                alliance.markModified('ourReps');
            }

            // ── Update other fields ──
            if (discordLink) {
                alliance.discordLink = discordLink;
                alliance.markModified('discordLink');
            }
            if (robloxLink) {
                alliance.robloxLink = robloxLink;
                alliance.markModified('robloxLink');
            }
            if (allianceServerLink) {
                alliance.allianceServerLink = allianceServerLink;
                alliance.markModified('allianceServerLink');
            }

            // ── Update team ──
            if (newTeam) {
                const oldTeamRoleId = alliance.team ? TEAM_ROLE_MAP[alliance.team] : null;
                const newTeamRoleId = TEAM_ROLE_MAP[newTeam];
                const newCategoryId = TEAM_CATEGORY_MAP[newTeam];

                // Move channel to new category
                if (alliance.welcomeChannelId) {
                    const ch = await client.channels.fetch(alliance.welcomeChannelId).catch(() => null);
                    if (ch) await ch.setParent(newCategoryId, { lockPermissions: false }).catch(console.error);
                }

                // Swap team roles on all their reps
                const theirRepIds = alliance.theirRepIds || [];
                for (const repId of theirRepIds) {
                    const member = await guild.members.fetch(repId).catch(() => null);
                    if (!member) continue;
                    if (oldTeamRoleId && member.roles.cache.has(oldTeamRoleId)) {
                        // Check if they're in another alliance in the old team before removing
                        const { loadAlliances } = require('../utils/allianceStorage');
                        const allAlliances = await loadAlliances().catch(() => []);
                        const stillInOldTeam = allAlliances.some(a =>
                            a.groupName !== groupName &&
                            a.team === alliance.team &&
                            (a.theirRepIds || []).includes(repId)
                        );
                        if (!stillInOldTeam) {
                            await member.roles.remove(oldTeamRoleId).catch(console.error);
                        }
                    }
                    if (newTeamRoleId && !member.roles.cache.has(newTeamRoleId)) {
                        await member.roles.add(newTeamRoleId).catch(console.error);
                    }
                }

                alliance.team = newTeam;
                alliance.markModified('team');
            }

            // ── Rename alliance if requested ──
            if (newGroupName) {
                if (alliance.repRoleId) {
                    const theirRole = guild.roles.cache.get(alliance.repRoleId);
                    if (theirRole) await theirRole.setName(newGroupName).catch(console.error);
                }
                if (alliance.ourRepRoleId) {
                    const ourRole = guild.roles.cache.get(alliance.ourRepRoleId);
                    if (ourRole) await ourRole.setName(`Rep Pair | ${newGroupName}`).catch(console.error);
                }
                if (alliance.welcomeChannelId) {
                    const ch = await client.channels.fetch(alliance.welcomeChannelId).catch(() => null);
                    if (ch) await ch.setName(newGroupName.toLowerCase().replace(/\s+/g, '-')).catch(console.error);
                }
                alliance.groupName = newGroupName;
                alliance.markModified('groupName');
            }

            // ── Send updated welcome message if our reps changed ──
            if ((ourRep1 || ourRep2) && alliance.welcomeChannelId) {
                const channel = await client.channels.fetch(alliance.welcomeChannelId).catch(() => null);
                if (channel) {
                    const ourRepsArray = alliance.ourRepIds || [];
                    const welcomeMessage = `:tada: **Updated Representative Pair! | Kavi Café x ${newGroupName || groupName}** :tada:\n\nWe'd like to introduce your updated Kavi Café representative pair!\n\n:busts_in_silhouette: **Your Representative Pair**\nPlease meet your Kavi Café representatives:\n\n**• ${ourRepsArray[0] ? `<@${ourRepsArray[0]}>` : 'TBD'}**\n**• ${ourRepsArray[1] ? `<@${ourRepsArray[1]}>` : 'TBD'}**\n\n:handshake: We look forward to continuing our strong partnership!\n\n:coffee::sparkles: Thank you for being an amazing alliance — **Kavi Café** appreciates you! :sparkles::coffee:`;
                    await channel.send({ content: welcomeMessage });
                }
            }

            await saveAlliance(alliance);
            await refreshAllianceList(client);

            // ── Team log ──
            const changesArr = [];
            if (theirRep1 || theirRep2) changesArr.push(`Their reps updated`);
            if (ourRep1 || ourRep2) changesArr.push(`Our reps updated`);
            if (discordLink) changesArr.push(`Discord link updated`);
            if (robloxLink) changesArr.push(`Roblox link updated`);
            if (allianceServerLink) changesArr.push(`Alliance server link updated`);
            if (newTeam) changesArr.push(`Moved to Team ${newTeam}`);
            if (newGroupName) changesArr.push(`Renamed to ${newGroupName}`);
            if (changesArr.length > 0) {
                const editEmbed = new EmbedBuilder()
                    .setTitle(`✏️ Alliance Updated: ${newGroupName || groupName}`)
                    .setColor('Yellow')
                    .addFields(
                        { name: 'Changes', value: changesArr.join('\n') },
                        { name: 'Updated By', value: interaction.user.tag }
                    )
                    .setTimestamp();
                await postTeamLog(client, alliance.team || newTeam, newGroupName || groupName, editEmbed);
            }

            // ── Ask to kick removed reps ──
            if (removedTheirRepIds.length > 0) {
                const removedMentions = removedTheirRepIds.map(id => `<@${id}>`).join(', ');

                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`edit_kick_yes_${groupName.replace(/\s+/g, '_')}_${removedTheirRepIds.join('-')}`)
                        .setLabel('✅ Yes, Kick Them')
                        .setStyle(ButtonStyle.Danger),
                    new ButtonBuilder()
                        .setCustomId(`edit_kick_no_${interaction.user.id}`)
                        .setLabel('❌ No, Keep Them')
                        .setStyle(ButtonStyle.Secondary)
                );

                await interaction.editReply({
                    content: `✅ Alliance **${groupName}** successfully updated!\n\nThe following reps have been removed and their roles stripped: ${removedMentions}\n\nWould you like to kick them from the server as well?`,
                    components: [row]
                });
            } else {
                await interaction.editReply(`✅ Alliance **${groupName}** successfully updated!`);
            }

        } catch (err) {
            console.error('Error executing alliance-edit:', err);
            if (interaction.deferred || interaction.replied) {
                await interaction.editReply('❌ There was an error executing this command.');
            }
        }
    }
};