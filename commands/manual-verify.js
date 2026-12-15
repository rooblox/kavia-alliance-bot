const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { Alliance, ReminderState } = require('../db');
const { postTeamLog } = require('../utils/teamLog');

// For when the bot missed someone in verification. The bot gives the roles itself,
// so the role guard doesn't revert them, and it does everything a normal approval does.

const ALLIANCE_GUILD_ID      = '1385081586285940796';
const ALLIED_REPS_ROLE_ID    = '1417866883750957188';
const STAFF_VERIFIED_ROLE_ID = '1417981534421520515';
const BOT_PERMS_ROLE_ID      = '1485100238715883720';
const UNVERIFIED_ROLE_ID     = '1571285634264604802';
const STAFF_CHOICE           = '__STAFF__';

module.exports = {
    data: new SlashCommandBuilder()
        .setName('manual-verify')
        .setDescription('Verify someone the bot missed — gives their alliance roles properly')
        .addUserOption(o => o.setName('user').setDescription('Who to verify').setRequired(true))
        .addStringOption(o => o.setName('alliance').setDescription('Their alliance (or Kavià Staff)').setRequired(true).setAutocomplete(true))
        .addStringOption(o => o.setName('reason').setDescription('Why they\'re being verified by hand (shows in the log)').setMaxLength(300)),

    async autocomplete(interaction) {
        const focused = interaction.options.getFocused().toLowerCase();
        const all = await Alliance.find({}, { groupName: 1 }).lean().catch(() => []);
        const choices = [
            { name: '☕ Kavià Staff', value: STAFF_CHOICE },
            ...all.sort((a, b) => a.groupName.localeCompare(b.groupName)).map(a => ({ name: a.groupName.slice(0, 100), value: a.groupName.slice(0, 100) }))
        ].filter(c => c.name.toLowerCase().includes(focused));
        await interaction.respond(choices.slice(0, 25)).catch(() => {});
    },

    async execute(interaction, client) {
        if (!interaction.member?.roles.cache.has(BOT_PERMS_ROLE_ID) && !interaction.member?.roles.cache.has(STAFF_VERIFIED_ROLE_ID)) {
            return interaction.reply({ content: '❌ Only Kavià staff can use this command.', ephemeral: true });
        }
        await interaction.deferReply({ ephemeral: true });

        const guild = client.guilds.cache.get(ALLIANCE_GUILD_ID) || await client.guilds.fetch(ALLIANCE_GUILD_ID).catch(() => null);
        const user = interaction.options.getUser('user');
        const choice = interaction.options.getString('alliance');
        const reason = interaction.options.getString('reason') || 'No reason given';
        const member = await guild?.members.fetch(user.id).catch(() => null);
        if (!member) return interaction.editReply('❌ That person isn\'t in the alliance hub.');
        if (user.bot) return interaction.editReply('❌ That\'s a bot.');

        const done = [];
        const problems = [];
        const give = async (roleId, label) => {
            if (member.roles.cache.has(roleId)) return;
            await member.roles.add(roleId, `Manually verified by ${interaction.user.tag}: ${reason}`)
                .then(() => done.push(`Gave **${label}**`))
                .catch(err => problems.push(`Couldn't give ${label}: ${err.message}`));
        };

        let allianceName = null;
        let alliance = null;

        if (choice === STAFF_CHOICE) {
            await give(STAFF_VERIFIED_ROLE_ID, 'Staff role');
            await give(BOT_PERMS_ROLE_ID, 'bot perms');
        } else {
            alliance = await Alliance.findOne({ groupName: choice }).catch(() => null);
            if (!alliance) return interaction.editReply(`❌ Couldn't find an alliance called **${choice}**. Pick one from the list.`);
            allianceName = alliance.groupName;

            await give(ALLIED_REPS_ROLE_ID, 'Allied Reps');
            if (alliance.repRoleId) await give(alliance.repRoleId, `${allianceName} rep role`);

            if (!alliance.theirRepIds.includes(user.id)) {
                alliance.theirRepIds.push(user.id);
                alliance.theirReps = alliance.theirRepIds.map(id => `<@${id}>`).join(' ');
                alliance.markModified('theirRepIds');
                alliance.markModified('theirReps');
                await alliance.save().catch(err => problems.push(`Couldn't save them as a rep: ${err.message}`));
                done.push(`Added as a rep of **${allianceName}**`);
                if (alliance.theirRepIds.length >= 2) {
                    await ReminderState.deleteOne({ key: `missing_rep_${allianceName}` }).catch(() => {});
                }
            }
        }

        // No longer unverified
        if (member.roles.cache.has(UNVERIFIED_ROLE_ID)) {
            await member.roles.remove(UNVERIFIED_ROLE_ID, `Manually verified by ${interaction.user.tag}`)
                .then(() => done.push('Removed **Unverified**'))
                .catch(err => problems.push(`Couldn't remove Unverified: ${err.message}`));
        }
        await ReminderState.deleteOne({ key: `verify_reminder_${user.id}` }).catch(() => {});

        // Welcome them in their alliance channel, like a normal approval
        if (alliance?.welcomeChannelId) {
            const ch = await client.channels.fetch(alliance.welcomeChannelId).catch(() => null);
            if (ch) {
                await ch.send({
                    content: `<@&${alliance.repRoleId || ALLIED_REPS_ROLE_ID}>`,
                    embeds: [new EmbedBuilder()
                        .setTitle('🎉 New Representative Verified!')
                        .setDescription(
                            `Hey everyone! 👋 Please welcome your newest verified representative — <@${user.id}>! 🎊\n\n` +
                            `<@${user.id}> has been verified by PR Leadership and now has full access as an **Allied Representative** for **${allianceName}**.\n\n` +
                            `We're so glad to have you here — welcome to the Kavià Alliance Hub! ☕💜`
                        )
                        .setColor(0x9B59B6)
                        .setThumbnail(user.displayAvatarURL({ dynamic: true }))
                        .setFooter({ text: 'Kavià Café — Alliance Hub' })
                        .setTimestamp()],
                    allowedMentions: { roles: [alliance.repRoleId || ALLIED_REPS_ROLE_ID] }
                }).catch(() => {});
            }
        }

        // Log who did it
        if (alliance?.team) {
            await postTeamLog(client, alliance.team, allianceName, new EmbedBuilder()
                .setTitle('✅ Rep Verified Manually')
                .setColor(0x9B59B6)
                .addFields(
                    { name: 'Rep', value: `<@${user.id}> (${user.tag})`, inline: true },
                    { name: 'Verified By', value: `${interaction.user} (${interaction.user.tag})`, inline: true },
                    { name: 'Reason', value: reason.slice(0, 1024), inline: false }
                )
                .setTimestamp()).catch(() => {});
        }
        console.log(`[manual-verify] ${interaction.user.tag} verified ${user.tag} as ${choice === STAFF_CHOICE ? 'Kavià Staff' : allianceName} — ${reason}`);

        return interaction.editReply(
            `✅ **${user.tag}** is verified as ${choice === STAFF_CHOICE ? '**Kavià Staff**' : `a rep of **${allianceName}**`}.\n` +
            (done.length ? done.map(d => `• ${d}`).join('\n') : '• They already had everything') +
            (problems.length ? `\n⚠️ ${problems.join('\n⚠️ ')}` : '')
        );
    }
};
