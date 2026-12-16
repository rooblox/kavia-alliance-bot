const { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { loadAlliances } = require('../utils/allianceStorage');
const { CheckinSession } = require('../db');

const LOG_CHANNEL_ID = '1482430133561196625';
const CHECKIN_LOG_CHANNEL_ID = '1482430133561196625';
const ALLIED_REPS_ROLE_ID = '1417866883750957188';
const perms = require('../utils/perms'); // Staff Perms / Leadership Perms roles

const activeCheckins = new Map();

// Title used when staff mark a detected reply as "not the answers" (the restart scan looks for it)
const REJECTED_TITLE = '📋 Check-In Response — ↩️ Not the Answers';
// Title used when the rep deletes the message the bot had picked up
const DELETED_TITLE = '📋 Check-In Response — 🗑️ Message Deleted';
// Titles that mean "this detected reply was withdrawn — keep waiting"
const CLEARED_TITLES = [REJECTED_TITLE, DELETED_TITLE];

// Find the pending staff embed (in the alliance channel) that was posted for a given rep message.
// Staff embeds include a jump link to the rep's message, which contains its ID.
async function findStaffEmbedFor(channel, repMessageId, client, afterId) {
    const recent = await channel.messages.fetch({ limit: 100, ...(afterId ? { after: afterId } : {}) }).catch(() => null);
    if (!recent) return null;
    return [...recent.values()].find(m =>
        m.author.id === client.user.id &&
        m.embeds[0]?.title?.startsWith('📋 Check-In Response Received') &&
        m.embeds[0].fields?.some(f => f.value?.includes(repMessageId))
    ) || null;
}

// Staff review buttons attached to every detected check-in reply
function buildReviewRow(channelId) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`checkin_confirm_${channelId}`)
            .setLabel('✅ Confirm Response')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(`checkin_reject_${channelId}`)
            .setLabel('↩️ Not the Answers')
            .setStyle(ButtonStyle.Secondary)
    );
}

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

// Decide whether a message looks like actual check-in answers (not a question or side comment).
// Counts as answers if it has 3+ non-empty lines (e.g. "10\n10\nNo\nYes\nYes"),
// or contains 2+ numbers on one line (e.g. "10/10, 9/10, no, yes, yes").
function looksLikeCheckinAnswer(content = '') {
    const text = content.trim();
    if (!text) return false;
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length >= 3) return true;
    const numbers = text.match(/\b\d{1,2}\b/g) || [];
    return numbers.length >= 2;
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
                            { name: 'Date', value: `<t:${Math.floor(Date.now() / 1000)}:f>`, inline: false }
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
        const isConfirm = interaction.customId.startsWith('checkin_confirm_');
        const isReject = interaction.customId.startsWith('checkin_reject_');
        if (!isConfirm && !isReject) return;

        const channelId = interaction.customId.replace(isConfirm ? 'checkin_confirm_' : 'checkin_reject_', '');
        const checkin = activeCheckins.get(channelId);

        if (!checkin) {
            return interaction.reply({ content: '❌ This check-in is no longer active.', ephemeral: true });
        }

        const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
        if (!member || !perms.isLeadership(member)) {
            return interaction.reply({ content: '❌ Only PR Leadership can review check-in responses.', ephemeral: true });
        }

        // ── Not the answers: reset so the bot waits for the next proper reply ──
        if (isReject) {
            checkin.responded = false;
            await CheckinSession.findOneAndUpdate(
                { channelId },
                { responded: false },
                { new: true }
            ).catch(() => {});

            await interaction.update({
                embeds: [EmbedBuilder.from(interaction.message.embeds[0])
                    .setColor('Grey')
                    .setTitle(REJECTED_TITLE)
                    .setFooter({ text: `Marked by ${interaction.user.tag} • Waiting for the real answers` })],
                components: []
            });
            return;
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

    // Rep deleted the message the bot picked up → withdraw the staff embed and keep waiting.
    // If they already posted the proper answers afterwards, pick those up straight away.
    async handleCheckinDelete(message, client) {
        const channelId = message.channelId;
        const checkin = activeCheckins.get(channelId);
        if (!checkin || !checkin.responded || checkin.confirmed) return;

        const channel = message.channel || await client.channels.fetch(channelId).catch(() => null);
        if (!channel) return;

        const staffMsg = await findStaffEmbedFor(channel, message.id, client, checkin.messageId);
        if (!staffMsg) return; // the deleted message wasn't the one the bot picked up

        checkin.responded = false;
        await CheckinSession.findOneAndUpdate({ channelId }, { responded: false }, { new: true }).catch(() => {});

        await staffMsg.edit({
            embeds: [EmbedBuilder.from(staffMsg.embeds[0])
                .setColor('Grey')
                .setTitle(DELETED_TITLE)
                .setFooter({ text: 'The rep deleted this message • Waiting for the real answers' })],
            components: []
        }).catch(() => {});

        console.log(`[checkin] ${checkin.groupName}: picked-up reply was deleted — waiting for a new one`);

        // Look for proper answers already sent after the deleted message
        const after = await channel.messages.fetch({ limit: 100, after: message.id }).catch(() => null);
        if (!after) return;
        const sorted = [...after.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
        for (const m of sorted) {
            if (m.author.bot) continue;
            await this.handleCheckinReply(m, client);
            if (checkin.responded) break;
        }
    },

    // Rep edited a message: keep the staff embed in sync, or pick it up if it now looks like answers.
    async handleCheckinEdit(newMessage, client) {
        if (newMessage.partial) newMessage = await newMessage.fetch().catch(() => null);
        if (!newMessage || newMessage.author?.bot || !newMessage.guild) return;

        const checkin = activeCheckins.get(newMessage.channelId);
        if (!checkin || checkin.confirmed) return;
        if (newMessage.createdTimestamp <= checkin.startedAt) return;

        if (!checkin.responded) {
            await this.handleCheckinReply(newMessage, client);
            return;
        }

        const staffMsg = await findStaffEmbedFor(newMessage.channel, newMessage.id, client, checkin.messageId);
        if (!staffMsg) return;

        const embed = EmbedBuilder.from(staffMsg.embeds[0]);
        embed.setFields(staffMsg.embeds[0].fields.map(f =>
            f.name === 'Response'
                ? { name: 'Response (edited)', value: newMessage.content.slice(0, 1024) || 'No text content', inline: false }
                : f.name === 'Response (edited)'
                    ? { name: f.name, value: newMessage.content.slice(0, 1024) || 'No text content', inline: false }
                    : f
        ));
        await staffMsg.edit({ embeds: [embed] }).catch(() => {});
    },

    async handleCheckinReply(message, client) {
        if (message.author.bot) return;
        if (!message.guild) return;

        const checkin = activeCheckins.get(message.channel.id);
        if (!checkin || checkin.responded || checkin.confirmed) return;

        const member = await message.guild.members.fetch(message.author.id).catch(() => null);
        if (!isAllianceRep(member, message.channel.id, checkin.alliances)) return;

        // Ignore side comments like "it doesn't let me do so" — wait for the real answers
        if (!looksLikeCheckinAnswer(message.content)) return;

        checkin.responded = true;

        // Persist responded flag
        await CheckinSession.findOneAndUpdate(
            { channelId: message.channel.id },
            { responded: true },
            { new: true }
        ).catch(() => {});

        await message.react('👀').catch(() => {});

        const row = buildReviewRow(message.channel.id);

        await message.channel.send({
            content: `<@&${perms.leadershipPermsId()}>`,
            embeds: [new EmbedBuilder()
                .setTitle('📋 Check-In Response Received')
                .setColor('Blue')
                .addFields(
                    { name: 'Alliance', value: checkin.groupName, inline: true },
                    { name: 'Responded By', value: `${message.author.tag}`, inline: true },
                    { name: 'Response', value: message.content.slice(0, 1024) || 'No text content', inline: false },
                    { name: 'Message', value: `[Jump to message](${message.url})`, inline: true },
                    { name: 'Date', value: `<t:${Math.floor(Date.now() / 1000)}:f>`, inline: true }
                )
                .setFooter({ text: 'Only PR Leadership can confirm this response.' })
                .setTimestamp()],
            components: [row],
            allowedMentions: { roles: [perms.leadershipPermsId()] }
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
                        { name: 'Date', value: `<t:${Math.floor(Date.now() / 1000)}:f>`, inline: false }
                    )
                    .setTimestamp()]
            });
        }
    },

    activeCheckins,
    isAllianceRep,
    looksLikeCheckinAnswer,
    buildReviewRow,
    REJECTED_TITLE,
    CLEARED_TITLES
};

module.exports.activeCheckins = activeCheckins;