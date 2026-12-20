// ─────────────────────────────────────────────────────────────────────────────
//  Allied rep side of the dashboard
//  Reps only ever see THEIR OWN alliance(s): info, reps, strikes/warnings, rep requests,
//  check-ins and to-posts. Never staff notes, other alliances, pay or the staff bot.
//
//  Actions go through the bot's own code, exactly like doing it in Discord:
//    • Answer a check-in / send to-post proof → posted in their alliance channel under their
//      name ("via dashboard") and handed to the same check-in / to-post code a typed reply uses
//    • Request a rep → the real #request-a-rep panel buttons
//    • I Understand / Submit an Appeal → the real buttons on the strike notice in their channel
//    • Reply to a staff question on a rep request → the same 💬 Reply flow as the DM
// ─────────────────────────────────────────────────────────────────────────────
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder } = require('discord.js');
const db = require('../db');

const ALLIANCE_GUILD_ID = '1385081586285940796';
const ALLIED_REPS_ROLE_ID = '1417866883750957188';
const PANEL_CHANNEL_NAME = 'request-a-rep';
const WEBHOOK_NAME = 'Kavià Dashboard';
const CHECKIN_QUESTIONS = [
    'Please rate our communication on a scale of 1-10.',
    'How would you rate our activity on a scale of 1-10?',
    'Do you think Kavià can make any improvements in our alliance program? If yes, please let us know what we can improve.',
    'Do you feel that Kavià is maintaining a good reputation?',
    'Does your group have 2 reps provided from our staff team at Kavià? If not, please ping PR leadership and we will assist you.'
];
const NOTICE_PREFIXES = ['strike_understood_', 'discipline_understood_', 'appeal_start_'];

module.exports = function createRepApi({ client, bridge, resolveUsers, decorate }) {
    const { Alliance, RepRequest } = db;

    // Alliances this person represents (listed rep, or holds the alliance's rep role)
    async function myAlliances(member) {
        const all = await Alliance.find({}).lean();
        return all.filter(a => (a.theirRepIds || []).includes(member.id) || (a.repRoleId && member.roles.cache.has(a.repRoleId)));
    }
    function isRep(member, alliances) {
        return member.roles.cache.has(ALLIED_REPS_ROLE_ID) || alliances.length > 0;
    }
    async function memberOf(me) {
        return client.guilds.cache.get(ALLIANCE_GUILD_ID).members.fetch(me.id);
    }
    async function pickAlliance(member, name) {
        const mine = await myAlliances(member);
        return mine.find(a => a.groupName === name) || null;
    }

    // ── Post in the alliance channel under the rep's name, then hand it to the bot's own reply code ──
    const hookCache = new Map();
    async function getHook(channel) {
        if (hookCache.has(channel.id)) return hookCache.get(channel.id);
        try {
            const hooks = await channel.fetchWebhooks();
            let hook = hooks.find(h => h.name === WEBHOOK_NAME && h.owner?.id === client.user.id);
            if (!hook) hook = await channel.createWebhook({ name: WEBHOOK_NAME, reason: 'Allied reps answering from the dashboard' });
            hookCache.set(channel.id, hook);
            return hook;
        } catch (err) {
            console.warn(`[dashboard reps] No webhook in #${channel.name} (${err.message}) — posting as the bot instead`);
            hookCache.set(channel.id, null);
            return null;
        }
    }
    async function postAsRep(channel, member, content, files = []) {
        const hook = await getHook(channel);
        let msg;
        if (hook) {
            msg = await hook.send({
                username: `${member.displayName} (via dashboard)`.slice(0, 80),
                avatarURL: member.displayAvatarURL({ size: 128 }),
                content, files, allowedMentions: { parse: [] }
            });
            if (msg && !msg.reply) msg = await channel.messages.fetch(msg.id).catch(() => msg);
        } else {
            msg = await channel.send({
                embeds: [new EmbedBuilder()
                    .setAuthor({ name: `${member.displayName} (via dashboard)`, iconURL: member.displayAvatarURL({ size: 128 }) })
                    .setDescription(content.slice(0, 4096) || '​')
                    .setColor(0x9B59B6)],
                files, allowedMentions: { parse: [] }
            });
        }
        // The bot's reply handlers ignore bot/webhook messages — show it to them as the rep's own message
        return new Proxy(msg, {
            get(target, prop) {
                if (prop === 'author') return member.user;
                if (prop === 'member') return member;
                if (prop === 'webhookId') return null;
                if (prop === 'content') return content;
                const v = Reflect.get(target, prop, target);
                return typeof v === 'function' ? v.bind(target) : v;
            }
        });
    }

    // ── What a rep sees ──
    async function overview(me) {
        const member = await memberOf(me);
        const mine = await myAlliances(member);
        const guild = client.guilds.cache.get(ALLIANCE_GUILD_ID);
        const checkinCmd = client.commands.get('checkin');
        const topostCmd = client.commands.get('topost');

        const alliances = [];
        for (const a of mine) {
            const ch = a.welcomeChannelId ? await client.channels.fetch(a.welcomeChannelId).catch(() => null) : null;

            // Check-in waiting for an answer
            const ci = checkinCmd?.activeCheckins?.get(a.welcomeChannelId);
            const checkin = ci ? { active: true, responded: !!ci.responded, confirmed: !!ci.confirmed, startedAt: ci.startedAt || null, questions: CHECKIN_QUESTIONS } : null;

            // To-posts for this channel (+ the post text the bot sent)
            const toposts = [];
            for (const [key, t] of topostCmd?.activeToposts?.entries?.() || []) {
                if (t.channelId !== a.welcomeChannelId) continue;
                let post = [];
                if (ch && t.startedAt) {
                    const recent = await ch.messages.fetch({ limit: 40 }).catch(() => null);
                    post = [...(recent?.values() || [])]
                        .filter(m => m.author.id === client.user.id && m.createdTimestamp >= t.startedAt - 5000 && m.createdTimestamp <= t.startedAt + 120000)
                        .sort((x, y) => x.createdTimestamp - y.createdTimestamp)
                        .map(m => ({ content: m.content, embeds: m.embeds.map(e => e.toJSON()) }));
                }
                toposts.push({ key, responded: !!t.responded, confirmed: !!t.confirmed, startedAt: t.startedAt || null, post });
            }

            // Strike / discipline notices with buttons, from their channel (last 60 days)
            const notices = [];
            if (ch) {
                const recent = await ch.messages.fetch({ limit: 100 }).catch(() => null);
                for (const m of recent?.values() || []) {
                    if (m.author.id !== client.user.id || Date.now() - m.createdTimestamp > 60 * 86400000) continue;
                    const ids = m.components.flatMap(r => r.components.map(c => c.customId || ''));
                    if (!ids.some(id => NOTICE_PREFIXES.some(p => id.startsWith(p)))) continue;
                    notices.push({ channelId: ch.id, messageId: m.id, title: m.embeds[0]?.title || 'Notice', at: m.createdTimestamp });
                }
                notices.sort((x, y) => y.at - x.at);
            }

            alliances.push({
                name: a.groupName, team: a.team, section: a.section,
                discordLink: a.discordLink, robloxLink: a.robloxLink,
                channelId: a.welcomeChannelId || null, channelName: ch?.name || null,
                theirRepIds: a.theirRepIds || [], ourRepIds: a.ourRepIds || [],
                // no staff notes, no internal strike notes, no who-added
                strikes: (a.strikes || []).map(s => ({ number: s.number, reason: s.reason, addedOn: s.addedOn, removed: !!s.removed, removalReason: s.removed ? s.removalReason : null, removedOn: s.removedOn || null })),
                warnings: (a.warnings || []).map(w => ({ number: w.number, reason: w.reason, addedOn: w.addedOn })),
                checkin, toposts, notices
            });
        }

        const names = mine.map(a => a.groupName);
        const reqs = names.length || me.id ? await RepRequest.find({ $or: [{ groupName: { $in: names } }, { requesterId: me.id }] }).sort({ createdAt: -1 }).limit(50).lean() : [];
        const requests = reqs.map(r => ({
            id: String(r._id), type: r.type, status: r.status, groupName: r.groupName, count: r.count, reason: r.reason,
            movedTo: r.movedTo, assigned: r.assigned || [], declineReason: r.declineReason || null, createdAt: r.createdAt,
            mine: r.requesterId === me.id,
            openQuestion: r.requesterId === me.id ? (r.qa || []).filter(q => !q.answer).map(q => q.question).pop() || null : null
        }));

        // The #request-a-rep panel message
        let panel = null;
        const pch = guild?.channels.cache.find(c => c.name === PANEL_CHANNEL_NAME && c.isTextBased?.());
        if (pch) {
            const msgs = await pch.messages?.fetch?.({ limit: 20 })?.catch?.(() => null);
            const pm = [...(msgs?.values() || [])].find(m => m.author.id === client.user.id && m.components.some(r => r.components.some(c => c.customId === 'rr_new')));
            if (pm) panel = { channelId: pch.id, messageId: pm.id };
        }

        const ids = alliances.flatMap(a => [...a.theirRepIds, ...a.ourRepIds]).concat(requests.flatMap(r => r.assigned));
        return { alliances, requests, panel, users: await resolveUsers(ids) };
    }

    // ── Real messages a rep may open + which of their buttons they may press ──
    async function repMirror(me, member, channelId, messageId) {
        if (!/^\d+$/.test(String(channelId)) || !/^\d+$/.test(String(messageId))) return { status: 400, error: 'Bad message' };
        const guild = client.guilds.cache.get(ALLIANCE_GUILD_ID);
        const mine = await myAlliances(member);
        const ch = await client.channels.fetch(channelId).catch(() => null);
        if (!ch) return { status: 404, error: 'Channel not found' };
        let kind = null;
        if (ch.name === PANEL_CHANNEL_NAME && ch.guildId === guild?.id) kind = 'panel';
        else if (mine.some(a => a.welcomeChannelId === channelId)) kind = 'notice';
        if (!kind) return { status: 403, error: 'That message can\'t be opened here.' };
        const message = await ch.messages.fetch(messageId).catch(() => null);
        if (!message || message.author.id !== client.user.id) return { status: 404, error: 'Message not found' };
        const allowed = id => kind === 'panel'
            ? ['rr_new', 'rr_replace', 'rr_team'].includes(id)
            : (id.startsWith('appeal_start_') || ((id.startsWith('strike_understood_') || id.startsWith('discipline_understood_')) && id.includes(`_${me.id}_`)));
        if (kind === 'notice' && !message.components.some(r => r.components.some(c => NOTICE_PREFIXES.some(p => (c.customId || '').startsWith(p))))) {
            return { status: 403, error: 'That message can\'t be opened here.' };
        }
        return { message, allowed };
    }
    // Only show reps the buttons that are theirs
    function filterComponents(view, allowed) {
        view.components = (view.components || []).map(r => ({ ...r, components: (r.components || []).filter(c => c.type !== 2 || c.style === 5 || allowed(c.custom_id || '')) })).filter(r => r.components.length);
        return view;
    }

    // ── Router (called from server.js for reps) ──
    async function handle(req, res, me, parts, url, body, send, fail) {
        const member = await memberOf(me);

        if (req.method === 'GET') {
            if (parts[0] === 'overview') return send(res, 200, await overview(me));
            if (parts[0] === 'mirror') {
                const m = await repMirror(me, member, url.searchParams.get('channel'), url.searchParams.get('message'));
                if (m.error) return fail(res, m.status, m.error);
                const v = {
                    channelId: m.message.channelId, messageId: m.message.id, content: m.message.content,
                    embeds: m.message.embeds.map(e => e.toJSON()), components: m.message.components.map(r => r.toJSON()), at: m.message.createdTimestamp
                };
                return send(res, 200, await decorate(filterComponents(v, m.allowed)));
            }
            return fail(res, 404, 'Not found');
        }

        if (req.method === 'POST') {
            // Press a real button (panel / strike notice)
            if (parts[0] === 'mirror' && parts[1] === 'click') {
                const m = await repMirror(me, member, body.channelId, body.messageId);
                if (m.error) return fail(res, m.status, m.error);
                if (!m.allowed(String(body.customId || ''))) return fail(res, 403, 'That button isn\'t yours to press.');
                try {
                    console.log(`[dashboard] rep ${me.tag} pressed ${body.customId}`);
                    const sess = await bridge.clickRealMessage(client, member, m.message, body.customId, body.values);
                    return send(res, 200, await decorate(bridge.viewOf(sess)));
                } catch (err) { return fail(res, 400, err.message); }
            }

            // Answer a check-in
            if (parts[0] === 'checkin') {
                const a = await pickAlliance(member, body.alliance);
                if (!a?.welcomeChannelId) return fail(res, 404, 'Alliance not found.');
                const checkinCmd = client.commands.get('checkin');
                const ci = checkinCmd?.activeCheckins?.get(a.welcomeChannelId);
                if (!ci) return fail(res, 409, 'There is no check-in waiting right now.');
                if (ci.responded || ci.confirmed) return fail(res, 409, 'This check-in was already answered.');
                const answers = (Array.isArray(body.answers) ? body.answers : []).map(x => String(x || '').trim().slice(0, 400));
                if (answers.length !== 5 || answers.some(x => !x)) return fail(res, 400, 'Please answer all 5 questions.');
                const channel = await client.channels.fetch(a.welcomeChannelId);
                const content = answers.map((x, i) => `**${i + 1}.** ${x}`).join('\n');
                const msg = await postAsRep(channel, member, content);
                await checkinCmd.handleCheckinReply(msg, client);
                console.log(`[dashboard] rep ${me.tag} answered the check-in for ${a.groupName}`);
                return send(res, 200, { ok: true });
            }

            // Send to-post proof (link and/or screenshot)
            if (parts[0] === 'topost') {
                const a = await pickAlliance(member, body.alliance);
                if (!a?.welcomeChannelId) return fail(res, 404, 'Alliance not found.');
                const topostCmd = client.commands.get('topost');
                const open = [...(topostCmd?.activeToposts?.values?.() || [])].find(t => t.channelId === a.welcomeChannelId && !t.responded && !t.confirmed);
                if (!open) return fail(res, 409, 'There is no to-post waiting for proof right now.');
                const link = String(body.link || '').trim();
                if (link && !/^https?:\/\/\S+$/.test(link)) return fail(res, 400, 'That link doesn\'t look right — it should start with https://');
                const files = [];
                if (body.image) {
                    const mm = /^data:(image\/(png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(body.image));
                    if (!mm) return fail(res, 400, 'Screenshots must be PNG, JPG, GIF or WEBP.');
                    const buf = Buffer.from(mm[3], 'base64');
                    if (buf.length > 8 * 1024 * 1024) return fail(res, 400, 'That screenshot is too big (8 MB max).');
                    files.push(new AttachmentBuilder(buf, { name: `proof.${mm[2] === 'jpeg' ? 'jpg' : mm[2]}` }));
                }
                if (!link && !files.length) return fail(res, 400, 'Add a link to your post or a screenshot.');
                const note = String(body.note || '').trim().slice(0, 500);
                const channel = await client.channels.fetch(a.welcomeChannelId);
                const content = [`📢 To-post proof${note ? `: ${note}` : ''}`, link].filter(Boolean).join('\n');
                const msg = await postAsRep(channel, member, content, files);
                await topostCmd.handleTopostReply(msg, client);
                console.log(`[dashboard] rep ${me.tag} sent to-post proof for ${a.groupName}`);
                return send(res, 200, { ok: true });
            }

            // Reply to a staff question on their rep request (same 💬 Reply button as the DM)
            if (parts[0] === 'request-reply') {
                const r = await RepRequest.findById(String(body.requestId || '')).catch(() => null);
                if (!r || r.requesterId !== me.id) return fail(res, 404, 'Request not found.');
                const q = (r.qa || []).filter(x => !x.answer).pop();
                if (!q) return fail(res, 409, 'There\'s no question waiting.');
                const sess = bridge.startFromMessage(client, member, {
                    content: `**Kavià staff asked about your request for ${r.groupName}:**\n> ${q.question}`,
                    components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`rr_r_reply_${r._id}`).setLabel('💬 Reply').setStyle(ButtonStyle.Primary))]
                });
                return send(res, 200, await decorate(bridge.viewOf(sess)));
            }
            return fail(res, 404, 'Not found');
        }
        return fail(res, 405, 'Method not allowed');
    }

    return { myAlliances, isRep, handle };
};
