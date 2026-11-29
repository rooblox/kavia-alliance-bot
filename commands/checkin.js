const { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { loadAlliances } = require('../utils/allianceStorage');
const { CheckinSession } = require('../db');

const LOG_CHANNEL_ID = '1482430133561196625';
const CHECKIN_LOG_CHANNEL_ID = '1482430133561196625';
const ALLIED_REPS_ROLE_ID = '1417866883750957188';
const STAFF_ROLE_ID = '1485100238715883720';

const activeCheckins = new Map();

// A member counts as a rep for a check-in channel if they have the global Allied Reps role,
// the alliance's own rep role, or are listed in the alliance's theirRepIds.
function isAllianceRep(member, channelId, alliances = []) {
    if (!member) return false;
    if (member.roles.cache.has(ALLIED_REPS_ROLE_ID)) return true;
    const alliance = (alliances || []).find(a => a.welcomeChannelId === channelId);
    if (!alliance) return false;
    if (alliance.repRoleId && member.roles.cache.has(alliance.repRoleId)) return true;
    if (Array.isArray(alliance.theirRepIds) && alliance.theirRepIds.includes(member.id)) return true;
    return false;
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('checkin')
        .setDescription('Send the alliance check-in message to all alliance channels'),

    async execute(interaction, client) {
        await interaction.deferReply({ ephemeral: true });

        try {
            const alliances = await loadAlliances();
            if (!alliances.length) return await interaction.editReply('❌ No alliances found.');

            const logChannel = await client.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
            const checkinLogChannel = await client.channels.fetch(CHECKIN_LOG_CHANNEL_ID).catch(() => null);

            let sent = 0;
            let failed = 0;
            const failedAlliances = [];

            const buildTrackingEmbed = (alliances, checkins) => {
                const sections = ['Restaurants', 'Cafes', 'Others'];
                const lines = [];

                sections.forEach(section => {
                    const list = alliances.filter(a => a.section === section);
                    if (!list.length) return;

                    lines.push(`\n**— ${section} —**`);
                    list.forEach(a => {
                        if (!a.welcomeChannelId) {
                            lines.push(`⚠️ **${a.groupName}** — No channel set`);
                            return;
                        }
                        const checkin = checkins.get(a.welcomeChannelId);
                        if (!checkin) {
                            lines.push(`✅ **${a.groupName}** — Responded`);
                        } else if (checkin.confirmed) {
                            lines.push(`✅ **${a.groupName}** — Confirmed`);
                        } else if (checkin.responded) {
                            lines.push(`🔵 **${a.groupName}** — Awaiting staff review`);
                        } else if (checkin.noResponse) {
                            lines.push(`❌ **${a.groupName}** — No response (48hrs)`);
                        } else {
                            lines.push(`⏳ **${a.groupName}** — Awaiting response`);
                        }
                    });
                });

                return new EmbedBuilder()
                    .setTitle('📋 Alliance Check-In Tracker')
                    .setDescription(lines.join('\n'))
                    .setColor(0x9B59B6)
                    .setFooter({ text: `Started by ${interaction.user.tag} • Updates automatically` })
                    .setTimestamp();
            };

            let trackingMessage = null;
            if (checkinLogChannel) {
                trackingMessage = await checkinLogChannel.send({
                    embeds: [buildTrackingEmbed(alliances, activeCheckins)]
                });
            }

            for (const alliance of alliances) {
                if (!alliance.welcomeChannelId) {
                    failed++;
                    failedAlliances.push(`${alliance.groupName} (no channel set)`);
                    continue;
                }

                const channel = await client.channels.fetch(alliance.welcomeChannelId).catch(() => null);
                if (!channel) {
                    failed++;
                    failedAlliances.push(`${alliance.groupName} (channel not found)`);
                    continue;
                }

                try {
                    const checkinMessage = await channel.send({
                        content: `<@&${ALLIED_REPS_ROLE_ID}>`,
                        embeds: [new EmbedBuilder()
                            .setTitle('📋 Alliance Check-In')
                            .setDescription(
                                `Hello, <@&${ALLIED_REPS_ROLE_ID}>\n\n` +
                                `It is time for our alliance check-in. This will take place once every 2 weeks. Your response is **mandatory**, and you will receive a strike if you do not answer our questions within **48 hours** unless you have a valid reason for the delay.\n\n` +
                                `Please respond honestly. This will help us see areas where we can improve.\n\n` +
                                `**1.** Please rate our communication on a scale of 1-10.\n` +
                                `**2.** How would you rate our activity on a scale of 1-10?\n` +
                                `**3.** Do you think Kavià can make any improvements in our alliance program? If yes, please let us know what we can improve.\n` +
                                `**4.** Do you feel that Kavià is maintaining a good reputation?\n` +
                                `**5.** Does your group have 2 reps provided from our staff team at Kavià? If not, please ping PR leadership and we will assist you.`
                            )
                            .setColor(0x9B59B6)
                            .setFooter({ text: 'Respond to these 5 questions in your channel • You have 48 hours to do so.' })
                            .setTimestamp()],
                        allowedMentions: { roles: [ALLIED_REPS_ROLE_ID] }
                    });

                    const sessionData = {
                        groupName: alliance.groupName,
                        channelId: alliance.welcomeChannelId,
                        responded: false,
                        confirmed: false,
                        noResponse: false,
                        reminder24Sent: false,
                        messageId: checkinMessage.id,
                        startedAt: Date.now(),
                        trackingMessageId: trackingMessage?.id,
                        alliances
                    };

                    activeCheckins.set(alliance.welcomeChannelId, sessionData);

                    // Persist to MongoDB
                    await CheckinSession.findOneAndUpdate(
                        { channelId: alliance.welcomeChannelId },
                        {
                            groupName: alliance.groupName,
                            responded: false,
                            confirmed: false,
                            noResponse: false,
                            reminder24Sent: false,
                            messageId: checkinMessage.id,
                            startedAt: sessionData.startedAt,
                            trackingMessageId: trackingMessage?.id ?? null
                        },
                        { upsert: true, new: true }
                    ).catch(err => console.error('Failed to persist checkin session:', err));

                    sent++;

                    if (trackingMessage) {
                        await trackingMessage.edit({
                            embeds: [buildTrackingEmbed(alliances, activeCheckins)]
                        }).catch(() => {});
                    }

                } catch (err) {
                    console.error(`Failed to send checkin to ${alliance.groupName}:`, err);
                    failed++;
                    failedAlliances.push(`${alliance.groupName} (send failed)`);
                }
            }

            if (trackingMessage) {
                await trackingMessage.edit({
                    embeds: [buildTrackingEmbed(alliances, activeCheckins)]
                }).catch(() => {});
            }

            if (logChannel) {
                await logChannel.send({
                    embeds: [new EmbedBuilder()
                        .setTitle('📋 Alliance Check-In Started')
                        .setColor(0x9B59B6)
                        .addFields(
                            { name: 'Started By', value: interaction.user.tag, inline: true },
                            { name: 'Sent To', value: `${sent} alliance(s)`, inline: true },
                            { name: 'Failed', value: failed > 0 ? `${failed} alliance(s)\n${failedAlliances.join('\n')}` : 'None', inline: false },
                            { name: 'Date', value: new Date().toLocaleString(), inline: false }
                        )
                        .setTimestamp()]
                });
            }

            await interaction.editReply(`✅ Check-in sent to **${sent}** alliance(s)${failed > 0 ? `\n⚠️ Failed for: ${failedAlliances.join(', ')}` : ''}`);

        } catch (err) {
            console.error('Error executing checkin:', err);
            if (interaction.deferred || interaction.replied) {
                await interaction.editReply('❌ There was an error executing this command.');
            }
        }
    },

    async handleButton(interaction, client) {
        if (!interaction.customId.startsWith('checkin_confirm_')) return;

        const channelId = interaction.customId.replace('checkin_confirm_', '');
        const checkin = activeCheckins.get(channelId);

        if (!checkin) {
            return interaction.reply({ content: '❌ This check-in is no longer active.', ephemeral: true });
        }

        const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
        if (!member || !member.roles.cache.has(STAFF_ROLE_ID)) {
            return interaction.reply({ content: '❌ Only PR Leadership can confirm check-in responses.', ephemeral: true });
        }

        checkin.confirmed = true;

        await interaction.update({
            embeds: [EmbedBuilder.from(interaction.message.embeds[0])
                .setColor('Green')
                .setTitle('📋 Check-In Response — ✅ Confirmed')],
            components: []
        });

        if (checkin.trackingMessageId) {
            const checkinLogChannel = await client.channels.fetch(CHECKIN_LOG_CHANNEL_ID).catch(() => null);
            if (checkinLogChannel) {
                const trackingMessage = await checkinLogChannel.messages.fetch(checkin.trackingMessageId).catch(() => null);
                if (trackingMessage) {
                    const sections = ['Restaurants', 'Cafes', 'Others'];
                    const lines = [];

                    sections.forEach(section => {
                        const list = checkin.alliances.filter(a => a.section === section);
                        if (!list.length) return;
                        lines.push(`\n**— ${section} —**`);
                        list.forEach(a => {
                            if (!a.welcomeChannelId) {
                                lines.push(`⚠️ **${a.groupName}** — No channel set`);
                                return;
                            }
                            const c = activeCheckins.get(a.welcomeChannelId);
                            if (!c || c.confirmed) {
                                lines.push(`✅ **${a.groupName}** — Confirmed`);
                            } else if (c.responded) {
                                lines.push(`🔵 **${a.groupName}** — Awaiting staff review`);
                            } else if (c.noResponse) {
                                lines.push(`❌ **${a.groupName}** — No response (48hrs)`);
                            } else {
                                lines.push(`⏳ **${a.groupName}** — Awaiting response`);
                            }
                        });
                    });

                    await trackingMessage.edit({
                        embeds: [new EmbedBuilder()
                            .setTitle('📋 Alliance Check-In Tracker')
                            .setDescription(lines.join('\n'))
                            .setColor(0x9B59B6)
                            .setFooter({ text: 'Updates automatically' })
                            .setTimestamp()]
                    }).catch(() => {});
                }
            }
        }

        activeCheckins.delete(channelId);
        // Remove from MongoDB
        await CheckinSession.deleteOne({ channelId }).catch(() => {});
    },

    async handleCheckinReply(message, client) {
        if (message.author.bot) return;
        if (!message.guild) return;

        const checkin = activeCheckins.get(message.channel.id);
        if (!checkin || checkin.responded || checkin.confirmed) return;

        const member = await message.guild.members.fetch(message.author.id).catch(() => null);
        if (!isAllianceRep(member, message.channel.id, checkin.alliances)) return;

        checkin.responded = true;

        // Persist responded flag
        await CheckinSession.findOneAndUpdate(
            { channelId: message.channel.id },
            { responded: true },
            { new: true }
        ).catch(() => {});

        await message.react('👀').catch(() => {});

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`checkin_confirm_${message.channel.id}`)
                .setLabel('✅ Confirm Response')
                .setStyle(ButtonStyle.Success)
        );

        await message.channel.send({
            content: `<@&${STAFF_ROLE_ID}>`,
            embeds: [new EmbedBuilder()
                .setTitle('📋 Check-In Response Received')
                .setColor('Blue')
                .addFields(
                    { name: 'Alliance', value: checkin.groupName, inline: true },
                    { name: 'Responded By', value: `${message.author.tag}`, inline: true },
                    { name: 'Response', value: message.content.slice(0, 1024) || 'No text content', inline: false },
                    { name: 'Date', value: new Date().toLocaleString(), inline: false }
                )
                .setFooter({ text: 'Only PR Leadership can confirm this response.' })
                .setTimestamp()],
            components: [row],
            allowedMentions: { roles: [STAFF_ROLE_ID] }
        });

        if (checkin.trackingMessageId) {
            const checkinLogChannel = await client.channels.fetch(CHECKIN_LOG_CHANNEL_ID).catch(() => null);
            if (checkinLogChannel) {
                const trackingMessage = await checkinLogChannel.messages.fetch(checkin.trackingMessageId).catch(() => null);
                if (trackingMessage) {
                    const sections = ['Restaurants', 'Cafes', 'Others'];
                    const lines = [];

                    sections.forEach(section => {
                        const list = checkin.alliances.filter(a => a.section === section);
                        if (!list.length) return;
                        lines.push(`\n**— ${section} —**`);
                        list.forEach(a => {
                            if (!a.welcomeChannelId) {
                                lines.push(`⚠️ **${a.groupName}** — No channel set`);
                                return;
                            }
                            const c = activeCheckins.get(a.welcomeChannelId);
                            if (!c || c.confirmed) {
                                lines.push(`✅ **${a.groupName}** — Confirmed`);
                            } else if (c.responded) {
                                lines.push(`🔵 **${a.groupName}** — Awaiting staff review`);
                            } else if (c.noResponse) {
                                lines.push(`❌ **${a.groupName}** — No response (48hrs)`);
                            } else {
                                lines.push(`⏳ **${a.groupName}** — Awaiting response`);
                            }
                        });
                    });

                    await trackingMessage.edit({
                        embeds: [new EmbedBuilder()
                            .setTitle('📋 Alliance Check-In Tracker')
                            .setDescription(lines.join('\n'))
                            .setColor(0x9B59B6)
                            .setFooter({ text: 'Updates automatically' })
                            .setTimestamp()]
                    }).catch(() => {});
                }
            }
        }

        const logChannel = await client.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
        if (logChannel) {
            await logChannel.send({
                embeds: [new EmbedBuilder()
                    .setTitle('🔵 Check-In Response — Awaiting Review')
                    .setColor('Blue')
                    .addFields(
                        { name: 'Alliance', value: checkin.groupName, inline: true },
                        { name: 'Responded By', value: `${message.author.tag}`, inline: true },
                        { name: 'Channel', value: `<#${message.channel.id}>`, inline: true },
                        { name: 'Response', value: message.content.slice(0, 1024) || 'No text content', inline: false },
                        { name: 'Date', value: new Date().toLocaleString(), inline: false }
                    )
                    .setTimestamp()]
            });
        }
    },

    activeCheckins,
    isAllianceRep
};

module.exports.activeCheckins = activeCheckins;