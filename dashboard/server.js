// ─────────────────────────────────────────────────────────────────────────────
//  Kavià Dashboard — a small website that runs inside the alliance bot.
//  No extra packages (uses Node's built-in web server) and no extra Railway service.
//
//  Railway variables:
//    DISCORD_CLIENT_SECRET  (required) — Discord Developer Portal → OAuth2 → Client Secret
//    DASHBOARD_URL          (optional) — e.g. https://kavia.up.railway.app  (defaults to Railway's domain)
//    SESSION_SECRET         (optional) — any long random text; keeps logins valid across restarts
//    STAFF_DB_NAME          (optional) — the staff bot's database name if it can't be found automatically
//
//  Who sees what:
//    Staff Perms / [PR] | Staff Role → Overview, Alliances, Rep Activity (+ add notes, mark rep-left alerts seen)
//    Leadership Perms / Administrator → everything, incl. Staff & Pay, Staff Bot, removing notes / reps
//
//  Actions like adding/editing alliances, strikes, rep requests and pay run through dashboard/bridge.js:
//  the website presses the same slash commands and buttons as the logged-in person, through the bot's own
//  handlers — so permissions, logs and DMs are exactly the same as in Discord.
// ─────────────────────────────────────────────────────────────────────────────
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EmbedBuilder } = require('discord.js');
const mongoose = require('mongoose');
const perms = require('../utils/perms');
const db = require('../db');
const bridge = require('./bridge');
const createRepApi = require('./reps');

const ALLIANCE_GUILD_ID = '1385081586285940796';
const LOG_CHANNEL_ID = '1462580398935642144';
const SESSION_DAYS = 7;
const PAY_REVIEW_CHANNEL_ID = '1560760489070432256';
const USAGE_CHANNEL_ID = '1584222399048589352';   // one card per person + a summary card
const VISIT_GAP_MS = 30 * 60 * 1000;              // a new "visit" after 30 min away

// Commands that post into "the channel you ran it in" — the website asks which channel
const NEEDS_CHANNEL = new Set(['alliance-list-post']);

module.exports = function startDashboard(client, helpers = {}) {
    const PORT = Number(process.env.PORT) || 3000;
    const BASE_URL = (process.env.DASHBOARD_URL ||
        (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${PORT}`)).replace(/\/+$/, '');
    const SECURE = BASE_URL.startsWith('https://');
    const CLIENT_ID = process.env.DISCORD_CLIENT_ID || client.application?.id || client.user.id;
    const CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || '';
    const SECRET = process.env.SESSION_SECRET ||
        crypto.createHash('sha256').update(`kavia-dashboard:${process.env.TOKEN || crypto.randomBytes(32).toString('hex')}`).digest('hex');
    const REDIRECT_URI = `${BASE_URL}/callback`;
    const PAGE = fs.readFileSync(path.join(__dirname, 'index.html'));
    // Alliances artwork (dashboard/logo.jpg) — falls back to the server icon if the file is missing
    const LOGO_FILE = path.join(__dirname, 'logo.jpg');
    const LOGO = fs.existsSync(LOGO_FILE) ? fs.readFileSync(LOGO_FILE) : null;

    // ── Sessions: signed cookie holding { uid, exp } ──
    const sign = data => crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
    function makeSession(uid) {
        const data = Buffer.from(JSON.stringify({ uid, exp: Date.now() + SESSION_DAYS * 86400000 })).toString('base64url');
        return `${data}.${sign(data)}`;
    }
    function readSession(value) {
        if (!value || !value.includes('.')) return null;
        const [data, sig] = value.split('.');
        const good = sign(data);
        if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
        try {
            const s = JSON.parse(Buffer.from(data, 'base64url').toString());
            return s.exp > Date.now() ? s : null;
        } catch { return null; }
    }
    const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
    const cookie = (name, value, maxAge) => `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${SECURE ? '; Secure' : ''}`;

    // ── Who is this? Re-checked against their Discord roles (cached 60s) ──
    const accessCache = new Map();
    async function getAccess(uid) {
        const hit = accessCache.get(uid);
        if (hit && hit.at > Date.now() - 60000) return hit.access;
        const guild = client.guilds.cache.get(ALLIANCE_GUILD_ID);
        const member = guild ? await guild.members.fetch(uid).catch(() => null) : null;
        let access = null;
        const base = member && { id: uid, name: member.displayName, tag: member.user.tag, avatar: member.displayAvatarURL({ size: 64 }) };
        if (member && perms.isStaff(member)) {
            access = { ...base, staff: true, rep: false, leadership: perms.isLeadership(member) };
        } else if (member && repApi) {
            // Allied reps get their own limited view (their alliance only)
            const mine = await repApi.myAlliances(member).catch(() => []);
            if (repApi.isRep(member, mine)) access = { ...base, staff: false, rep: true, leadership: false, alliances: mine.map(a => a.groupName) };
        }
        accessCache.set(uid, { at: Date.now(), access });
        return access;
    }

    // ── Discord names/avatars for IDs (cached 10 min) ──
    const userCache = new Map();
    async function resolveUsers(ids) {
        const out = {};
        const guild = client.guilds.cache.get(ALLIANCE_GUILD_ID);
        await Promise.all([...new Set(ids.filter(id => /^\d{15,22}$/.test(String(id))))].map(async id => {
            const hit = userCache.get(id);
            if (hit && hit.at > Date.now() - 600000) return (out[id] = hit.u);
            const m = guild?.members.cache.get(id);
            const user = m?.user || client.users.cache.get(id) || await client.users.fetch(id).catch(() => null);
            const u = user
                ? { name: m?.displayName || user.globalName || user.username, tag: user.tag, avatar: user.displayAvatarURL({ size: 64 }), inHub: !!m }
                : { name: `Unknown (${id})`, tag: null, avatar: null, inHub: false };
            userCache.set(id, { at: Date.now(), u });
            out[id] = u;
        }));
        return out;
    }
    const mentionIds = str => [...String(str || '').matchAll(/<@!?(\d+)>/g)].map(m => m[1]);

    // Names for every <@user>, <@&role> and <#channel> in a bridge view, so the page can show them
    async function decorate(view) {
        const text = JSON.stringify(view);
        const guild = client.guilds.cache.get(ALLIANCE_GUILD_ID);
        const roles = {}, channels = {};
        for (const [, id] of text.matchAll(/<@&(\d+)>/g)) { const r = guild?.roles.cache.get(id); roles[id] = r ? { name: r.name, color: r.hexColor } : { name: 'role' }; }
        for (const [, id] of text.matchAll(/<#(\d+)>/g)) { const c = client.channels.cache.get(id); channels[id] = c?.name || 'channel'; }
        return { ...view, users: await resolveUsers(mentionIds(text)), roles, channels };
    }
    let repApi = null; // set right below (needs decorate)
    const messageView = m => ({
        channelId: m.channelId, messageId: m.id, content: m.content,
        embeds: m.embeds.map(e => e.toJSON()), components: m.components.map(r => r.toJSON()), at: m.createdTimestamp
    });

    // ── Staff bot database (same MongoDB cluster, different database) ──
    let staffDbName = process.env.STAFF_DB_NAME || null;
    async function staffDb() {
        const mc = mongoose.connection.client;
        if (!staffDbName) {
            try {
                const { databases } = await mc.db().admin().listDatabases();
                for (const d of databases) {
                    if (['admin', 'local', 'config', 'alliance-bot'].includes(d.name)) continue;
                    const cols = await mc.db(d.name).listCollections({ name: 'staffrecords' }).toArray();
                    if (cols.length) { staffDbName = d.name; break; }
                }
            } catch (err) { console.warn('[dashboard] Could not list databases:', err.message); }
            if (!staffDbName) {
                const fromUri = (process.env.MONGODB_URI || '').match(/mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/)?.[1];
                staffDbName = fromUri || 'test';
            }
            console.log(`[dashboard] Staff bot database: ${staffDbName}`);
        }
        return mc.db(staffDbName);
    }

    // ── Log every dashboard action so leadership can see who did what ──
    async function logAction(who, title, details) {
        const ch = await client.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
        if (!ch) return;
        await ch.send({ embeds: [new EmbedBuilder()
            .setTitle(`🖥️ Dashboard — ${title}`)
            .setDescription(details)
            .addFields({ name: 'Done by', value: `<@${who.id}> (${who.tag})`, inline: true })
            .setColor(0x9B59B6)
            .setFooter({ text: 'Kavià Café — Dashboard' })
            .setTimestamp()] }).catch(() => {});
    }

    // ── Small helpers ──
    function send(res, status, body, headers = {}) {
        const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
        res.writeHead(status, {
            'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Frame-Options': 'DENY',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'same-origin',
            'Content-Security-Policy': "default-src 'self'; img-src 'self' https://cdn.discordapp.com data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
            ...headers
        });
        res.end(isJson ? JSON.stringify(body) : body);
    }
    const redirect = (res, to, headers = {}) => { res.writeHead(302, { Location: to, ...headers }); res.end(); };
    function readBody(req, limit = 20000) {
        return new Promise(resolve => {
            let data = '';
            req.on('data', c => { data += c; if (data.length > limit) req.destroy(); });
            req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
        });
    }
    const fail = (res, status, error) => send(res, status, { error });

    repApi = createRepApi({ client, bridge, resolveUsers, decorate });

    // ─────────────────────────── API handlers ───────────────────────────
    const { Alliance, RepRequest, RepLeftAlert, PaySession, StaffRobloxUsername, PayFollowUp, WeeklyStats } = db;

    async function apiOverview() {
        const [alliances, openRequests, openAlerts, recentAlerts, recentRequests] = await Promise.all([
            Alliance.find({}).lean(),
            RepRequest.countDocuments({ status: { $in: ['open', 'partial'] } }),
            RepLeftAlert.countDocuments({ removedBy: null, awareBy: null, rejoinedAt: null }),
            RepLeftAlert.find({}).sort({ createdAt: -1 }).limit(5).lean(),
            RepRequest.find({}).sort({ createdAt: -1 }).limit(5).lean()
        ]);
        const byTeam = {};
        let activeStrikes = 0, missingReps = 0;
        for (const a of alliances) {
            const t = a.team ? `Team ${a.team}` : 'No team';
            byTeam[t] = (byTeam[t] || 0) + 1;
            activeStrikes += (a.strikes || []).filter(s => !s.removed).length;
            if (!(a.theirRepIds || []).length || !(a.ourRepIds || []).length) missingReps++;
        }
        const ids = [...recentAlerts.flatMap(a => [a.userId, a.awareBy, a.removedBy, a.remindBy]), ...recentRequests.flatMap(r => [r.requesterId, ...(r.assigned || [])])].filter(Boolean);
        return {
            counts: { alliances: alliances.length, activeStrikes, openRequests, openAlerts, missingReps },
            byTeam,
            recentAlerts: recentAlerts.map(slimAlert),
            recentRequests: recentRequests.map(slimRequest),
            users: await resolveUsers(ids)
        };
    }

    async function apiAlliances() {
        const list = await Alliance.find({}).sort({ groupName: 1 }).lean();
        return {
            alliances: list.map(a => ({
                name: a.groupName,
                team: a.team,
                section: a.section,
                theirRepIds: a.theirRepIds || [],
                ourRepIds: a.ourRepIds || [],
                activeStrikes: (a.strikes || []).filter(s => !s.removed).length,
                activeNotes: (a.notes || []).filter(n => !n.removed).length,
                addedAt: a.addedAt
            })),
            users: await resolveUsers(list.flatMap(a => [...(a.theirRepIds || []), ...(a.ourRepIds || [])]))
        };
    }

    async function apiAlliance(name) {
        const a = await Alliance.findOne({ groupName: name }).lean();
        if (!a) return null;
        const [requests, alerts] = await Promise.all([
            RepRequest.find({ groupName: name }).sort({ createdAt: -1 }).limit(20).lean(),
            RepLeftAlert.find({ allianceName: name }).sort({ createdAt: -1 }).limit(20).lean()
        ]);
        const ids = [
            ...(a.theirRepIds || []), ...(a.ourRepIds || []), ...mentionIds(a.theirReps), ...mentionIds(a.ourReps),
            a.addedBy, ...requests.flatMap(r => [r.requesterId, ...(r.assigned || []), ...(r.joins || []).map(j => j.repId)]), ...alerts.flatMap(x => [x.userId, x.awareBy, x.removedBy, x.remindBy])
        ].filter(Boolean);
        return {
            alliance: {
                name: a.groupName, team: a.team, section: a.section,
                theirRepIds: a.theirRepIds || [], ourRepIds: a.ourRepIds || [],
                discordLink: a.discordLink, robloxLink: a.robloxLink, allianceServerLink: a.allianceServerLink,
                addedBy: a.addedBy, addedAt: a.addedAt,
                strikes: a.strikes || [], warnings: a.warnings || [], notes: a.notes || []
            },
            requests: requests.map(slimRequest),
            alerts: alerts.map(slimAlert),
            users: await resolveUsers(ids)
        };
    }

    function slimAlert(x) {
        return {
            id: String(x._id), userId: x.userId, userTag: x.userTag, allianceName: x.allianceName, isTheirRep: x.isTheirRep,
            awareBy: x.awareBy, awareAt: x.awareAt, removedBy: x.removedBy, removedAt: x.removedAt,
            remindBy: x.remindBy, remindAt: x.remindAt, reminded: x.reminded, rejoinedAt: x.rejoinedAt, createdAt: x.createdAt
        };
    }
    function slimRequest(r) {
        return {
            id: String(r._id), type: r.type, status: r.status, movedTo: r.movedTo, requesterId: r.requesterId,
            groupName: r.groupName, registered: r.registered, count: r.count, reason: r.reason,
            assigned: r.assigned || [], replaced: r.replaced || [], declinedBy: r.declinedBy, declineReason: r.declineReason,
            joins: (r.joins || []).map(j => ({ repId: j.repId, status: j.status, joinedAt: j.joinedAt })),
            staffChannelId: r.staffChannelId || null, staffMessageId: r.staffMessageId || null,
            createdAt: r.createdAt
        };
    }

    async function apiRepActivity() {
        const [alerts, requests] = await Promise.all([
            RepLeftAlert.find({}).sort({ createdAt: -1 }).limit(150).lean(),
            RepRequest.find({}).sort({ createdAt: -1 }).limit(150).lean()
        ]);
        const ids = [
            ...alerts.flatMap(a => [a.userId, a.awareBy, a.removedBy, a.remindBy]),
            ...requests.flatMap(r => [r.requesterId, ...(r.assigned || []), ...(r.replaced || []), r.declinedBy, ...(r.joins || []).map(j => j.repId)])
        ].filter(Boolean);
        return { alerts: alerts.map(slimAlert), requests: requests.map(slimRequest), users: await resolveUsers(ids) };
    }

    async function apiStaffPay() {
        const [session, usernames, followUps, stats] = await Promise.all([
            PaySession.findOne({ key: 'current' }).lean(),
            StaffRobloxUsername.find({}).sort({ updatedAt: -1 }).lean(),
            PayFollowUp.find({}).sort({ createdAt: -1 }).limit(100).lean(),
            WeeklyStats.findOne({ key: 'stats' }).lean()
        ]);
        const records = Object.values(session?.records || {}).map(r => ({
            userId: r.userId, displayName: r.displayName, role: r.role, base: r.base, finalPay: r.finalPay,
            deductions: r.deductions, msgCount: r.msgCount, isLOA: r.isLOA, overrideBy: r.overrideBy, overrideReason: r.overrideReason,
            robloxUsername: r.robloxUsername, robloxInGroup: r.robloxInGroup,
            quota: r.quota ? { month: r.quota.month, awarenessClaimed: r.quota.awarenessClaimed, awarenessPosted: r.quota.awarenessPosted, alliances: (r.quota.alliances || []).length } : null
        })).sort((a, b) => (b.finalPay || 0) - (a.finalPay || 0));
        const ids = [
            ...records.map(r => r.userId), session?.initiator, ...usernames.map(u => u.userId),
            ...followUps.flatMap(f => [f.memberId, f.requesterId]),
            ...Object.keys(stats?.current?.memberMessages || {}).slice(0, 50)
        ].filter(Boolean);
        return {
            session: session ? { initiator: session.initiator, updatedAt: session.updatedAt, records } : null,
            usernames: usernames.map(u => ({ userId: u.userId, robloxUsername: u.robloxUsername, robloxUserId: u.robloxUserId, updatedAt: u.updatedAt })),
            followUps: followUps.map(f => ({ kind: f.kind, memberId: f.memberId, requesterId: f.requesterId, amount: f.amount, dueAt: f.dueAt, done: f.done, createdAt: f.createdAt })),
            stats: stats ? { current: stats.current, last: stats.last, lastReportAt: stats.lastReportAt } : null,
            users: await resolveUsers(ids)
        };
    }

    async function apiStaffBot() {
        const sdb = await staffDb();
        const col = n => sdb.collection(n);
        const [staff, loas, sessions, payments, resignations] = await Promise.all([
            col('staffrecords').find({}).toArray(),
            col('loas').find({}).sort({ createdAt: -1 }).limit(150).toArray(),
            col('sessions').find({}).sort({ createdAt: -1 }).limit(200).toArray(),
            col('payments').find({}).sort({ createdAt: -1 }).limit(150).toArray(),
            col('resignations').find({}).sort({ createdAt: -1 }).limit(150).toArray()
        ]);
        const strip = a => (a || []).map(p => ({
            reason: p.reason, date: p.date, department: p.department, oldRank: p.oldRank, newRank: p.newRank,
            addedBy: p.addedBy?.username || p.addedBy?.id || null, removed: p.removed || false, removedReason: p.removedReason || null
        }));
        const staffOut = staff.map(s => ({
            id: String(s._id), rank: s.rank,
            warnings: strip(s.warnings), strikes: strip(s.strikes), terminations: strip(s.terminations), demotions: strip(s.demotions),
            blacklists: strip(s.blacklists),
            notes: (s.notes || []).map(n => ({ note: n.note, date: n.date, department: n.department, addedBy: n.addedBy?.username || null }))
        })).filter(s => s.warnings.length + s.strikes.length + s.terminations.length + s.demotions.length + s.blacklists.length + s.notes.length > 0 || s.rank);
        const ids = [
            ...staffOut.map(s => s.id), ...loas.map(l => l.userId), ...sessions.flatMap(s => [s.hostId, s.coHostId]),
            ...payments.flatMap(p => [p.targetId, p.offeredBy, p.paidBy]), ...resignations.map(r => r.userId)
        ].filter(Boolean);
        return {
            database: staffDbName,
            staff: staffOut,
            loas: loas.map(l => ({ userId: l.userId, username: l.username, department: l.department, reason: l.reason, timeGone: l.timeGone, returnDate: l.returnDate, status: l.status, createdAt: l.createdAt, returnedAt: l.returnedAt })),
            sessions: sessions.map(s => ({ hostId: s.hostId, coHostId: s.coHostId, shiftType: s.shiftType, time: s.time, scheduledDay: s.scheduledDay, weekStart: s.weekStart, status: s.status, sessionFireAt: s.sessionFireAt, createdAt: s.createdAt })),
            payments: payments.map(p => ({ targetId: p.targetId, targetTag: p.targetTag, offeredBy: p.offeredBy, offeredByTag: p.offeredByTag, amount: p.amount, currency: p.currency, description: p.description, department: p.department, status: p.status, paid: p.paid, paidAt: p.paidAt, robloxUsername: p.robloxUsername, createdAt: p.createdAt })),
            resignations: resignations.map(r => ({ userId: r.userId, userTag: r.userTag, department: r.department, reason: r.reason, lastDay: r.lastDay, resignedByTag: r.resignedByTag, createdAt: r.createdAt })),
            users: await resolveUsers(ids)
        };
    }

    // ── Actions ──
    async function addNote(me, name, text) {
        text = String(text || '').trim().slice(0, 1000);
        if (!text) return { status: 400, error: 'Write a note first.' };
        const a = await Alliance.findOne({ groupName: name });
        if (!a) return { status: 404, error: 'Alliance not found.' };
        if (!a.notes) a.notes = [];
        const note = { number: a.notes.length + 1, text, addedBy: `${me.tag} (dashboard)`, addedAt: new Date().toLocaleString(), followupDays: 0 };
        a.notes.push(note);
        a.markModified('notes');
        await a.save();
        await logAction(me, 'Note Added', `**${name}** — Note #${note.number}\n> ${text}`);
        return { ok: true };
    }
    async function removeNote(me, name, number) {
        const a = await Alliance.findOne({ groupName: name });
        if (!a) return { status: 404, error: 'Alliance not found.' };
        const note = (a.notes || []).find(n => n.number === Number(number) && !n.removed);
        if (!note) return { status: 404, error: 'Note not found or already removed.' };
        note.removed = true;
        note.removedBy = `${me.tag} (dashboard)`;
        note.removedAt = new Date().toLocaleString();
        a.markModified('notes');
        await a.save();
        await logAction(me, 'Note Removed', `**${name}** — Note #${note.number}\n> ${note.text}`);
        return { ok: true };
    }
    async function alertAware(me, id) {
        const doc = await RepLeftAlert.findById(id).catch(() => null);
        if (!doc) return { status: 404, error: 'Alert not found.' };
        if (doc.awareBy) return { status: 409, error: 'Already marked as seen.' };
        doc.awareBy = me.id; doc.awareAt = new Date();
        await doc.save();
        await helpers.refreshRepLeftMessages?.(doc);
        return { ok: true };
    }
    async function alertRemove(me, id) {
        const doc = await RepLeftAlert.findById(id).catch(() => null);
        if (!doc) return { status: 404, error: 'Alert not found.' };
        if (doc.removedBy) return { status: 409, error: 'Already removed.' };
        if (!helpers.removeRepFromAlliance) return { status: 500, error: 'Remove is not available.' };
        const note = await helpers.removeRepFromAlliance(doc);
        if (note && note.startsWith('Alliance not found')) return { status: 404, error: note };
        doc.removedBy = me.id; doc.removedAt = new Date();
        await doc.save();
        await helpers.refreshRepLeftMessages?.(doc);
        await logAction(me, 'Rep Removed', `**${doc.userTag}** removed as ${doc.isTheirRep ? 'a rep' : 'the Kavià rep'} of **${doc.allianceName}**.`);
        return { ok: true, note };
    }

    // Same split as Discord: staff can run STAFF_COMMANDS, leadership can run everything
    const staffCommands = helpers.staffCommands || new Set();
    const canRun = (me, name) => me.leadership || staffCommands.has(name);

    // The logged-in person's real Discord member (the bot acts as them)
    async function memberOf(me) {
        const guild = client.guilds.cache.get(ALLIANCE_GUILD_ID);
        return guild.members.fetch(me.id);
    }

    // Real Discord messages the website may show + press buttons on:
    //   • rep request staff cards (staff)  • pay review cards (leadership)
    async function mirrorMessage(me, channelId, messageId) {
        if (!/^\d+$/.test(String(channelId)) || !/^\d+$/.test(String(messageId))) return { status: 400, error: 'Bad message' };
        let allowed = false;
        if (channelId === PAY_REVIEW_CHANNEL_ID) {
            if (!me.leadership) return { status: 403, error: 'Leadership only' };
            allowed = true;
        } else if (await RepRequest.exists({ staffChannelId: channelId, staffMessageId: messageId })) {
            allowed = true;
        }
        if (!allowed) return { status: 403, error: 'That message can\'t be opened here.' };
        const ch = await client.channels.fetch(channelId).catch(() => null);
        const message = ch ? await ch.messages.fetch(messageId).catch(() => null) : null;
        if (!message || message.author.id !== client.user.id) return { status: 404, error: 'Message not found — it may have been deleted.' };
        return { message };
    }

    // ─────────────────────────── Usage channel ───────────────────────────
    // One card per person (edited on each visit) + one summary card. Saved in MongoDB (DashboardUser).
    const { DashboardUser, BotConfig } = db;
    const visitLocks = new Map();
    const KIND = { leadership: ['👑 Leadership', 0xF1C40F], staff: ['🛠️ Staff', 0x9B59B6], rep: ['🤝 Allied Rep', 0x3498DB] };
    async function usageChannel() { return client.channels.fetch(USAGE_CHANNEL_ID).catch(() => null); }

    function cardFor(doc, me) {
        const [label, color] = KIND[doc.kind] || KIND.staff;
        const ts = d => `<t:${Math.floor(new Date(d).getTime() / 1000)}:f>`;
        return new EmbedBuilder()
            .setAuthor({ name: String(me.name || 'Unknown').slice(0, 256), iconURL: /^https:\/\//.test(me.avatar || '') ? me.avatar : undefined })
            .setDescription(`<@${doc.userId}>`)
            .addFields(
                { name: 'Role', value: label + (doc.kind === 'rep' && me.alliances?.length ? `\n${me.alliances.slice(0, 5).join(', ')}` : ''), inline: true },
                { name: 'Visits', value: `**${doc.visits}**`, inline: true },
                { name: '\u200b', value: '\u200b', inline: true },
                { name: 'First visit', value: ts(doc.firstAt), inline: true },
                { name: 'Last visit', value: `${ts(doc.lastAt)} (<t:${Math.floor(new Date(doc.lastAt).getTime() / 1000)}:R>)`, inline: true }
            )
            .setColor(color)
            .setFooter({ text: 'Kavià Dashboard — usage' })
            .setTimestamp(doc.lastAt);
    }

    async function recordVisit(me) {
        if (visitLocks.get(me.id)) return;                // one update at a time per person
        visitLocks.set(me.id, true);
        try {
            const kind = me.rep ? 'rep' : me.leadership ? 'leadership' : 'staff';
            const now = new Date();
            let doc = await DashboardUser.findOne({ userId: me.id });
            const isNewVisit = !doc || now - doc.lastAt >= VISIT_GAP_MS;
            if (!doc) doc = new DashboardUser({ userId: me.id, firstAt: now });
            doc.lastAt = now;
            doc.kind = kind;
            if (!isNewVisit) { await doc.save(); return; }  // same visit — no card edit
            doc.visits += 1;

            const ch = await usageChannel();
            if (ch) {
                const embed = cardFor(doc, me);
                const msg = doc.messageId ? await ch.messages.fetch(doc.messageId).catch(() => null) : null;
                if (msg) await msg.edit({ embeds: [embed] }).catch(() => {});
                else {
                    // Keep the summary card at the very top of the channel
                    const hasSummary = await BotConfig.findOne({ key: 'dash_usage_summary' }).lean().catch(() => null);
                    if (!hasSummary?.value) await updateSummary().catch(() => {});
                    const sent = await ch.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch(err => console.error('[dashboard usage] Post failed:', err.message));
                    if (sent) doc.messageId = sent.id;
                }
            }
            await doc.save();
            scheduleSummary();
        } finally { visitLocks.delete(me.id); }
    }

    // Summary card: who has / hasn't used the site
    let summaryTimer = null;
    function scheduleSummary(delay = 60000) {
        if (summaryTimer) return;
        summaryTimer = setTimeout(() => { summaryTimer = null; updateSummary().catch(err => console.error('[dashboard usage] Summary failed:', err.message)); }, delay);
    }
    async function updateSummary() {
        const ch = await usageChannel();
        const guild = client.guilds.cache.get(ALLIANCE_GUILD_ID);
        if (!ch || !guild) return;
        const used = new Map((await DashboardUser.find({}).lean()).map(d => [d.userId, d]));
        const alliances = await Alliance.find({}).lean();
        const repIds = new Set(alliances.flatMap(a => a.theirRepIds || []));
        const staff = [], reps = [];
        for (const m of guild.members.cache.values()) {
            if (m.user.bot) continue;
            if (perms.isStaff(m)) staff.push(m);
            else if (repIds.has(m.id) || m.roles.cache.has('1417866883750957188')) reps.push(m);
        }
        const leaders = staff.filter(m => perms.isLeadership(m));
        const count = list => list.filter(m => used.has(m.id)).length;
        const notYet = staff.filter(m => !used.has(m.id)).sort((a, b) => a.displayName.localeCompare(b.displayName));
        const repsNotYet = reps.filter(m => !used.has(m.id)).length;
        const week = Date.now() - 7 * 86400000;
        const activeWeek = [...used.values()].filter(d => new Date(d.lastAt) >= week).length;
        const totalVisits = [...used.values()].reduce((n, d) => n + (d.visits || 0), 0);

        let notYetText = notYet.map(m => `<@${m.id}>`).join(' ');
        if (notYetText.length > 1000) {
            const shown = [];
            for (const m of notYet) { if ((shown.join(' ') + ` <@${m.id}>`).length > 950) break; shown.push(`<@${m.id}>`); }
            notYetText = `${shown.join(' ')} …and ${notYet.length - shown.length} more`;
        }
        const embed = new EmbedBuilder()
            .setTitle('📊 Dashboard Usage')
            .setDescription(`Who's using the website. Each person has their own card below — it updates every time they visit.\n🔗 ${BASE_URL}`)
            .addFields(
                { name: '👑 Leadership', value: `**${count(leaders)}** / ${leaders.length} have used it`, inline: true },
                { name: '🛠️ Staff (all)', value: `**${count(staff)}** / ${staff.length} have used it`, inline: true },
                { name: '🤝 Allied reps', value: `**${count(reps)}** / ${reps.length} have used it`, inline: true },
                { name: '📅 Active this week', value: `**${activeWeek}** people`, inline: true },
                { name: '🔁 Total visits', value: `**${totalVisits}**`, inline: true },
                { name: '\u200b', value: '\u200b', inline: true },
                { name: `⏳ Staff who haven't logged in yet (${notYet.length})`, value: notYetText || 'Everyone has logged in 🎉', inline: false },
                { name: '⏳ Allied reps who haven\'t logged in yet', value: `${repsNotYet}`, inline: false }
            )
            .setColor(0xD16BE0)
            .setFooter({ text: 'Kavià Dashboard — updates automatically' })
            .setTimestamp();

        const saved = await BotConfig.findOne({ key: 'dash_usage_summary' }).lean().catch(() => null);
        const msg = saved?.value ? await ch.messages.fetch(saved.value).catch(() => null) : null;
        if (msg) await msg.edit({ embeds: [embed] }).catch(() => {});
        else {
            const sent = await ch.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch(() => null);
            if (sent) await BotConfig.updateOne({ key: 'dash_usage_summary' }, { value: sent.id }, { upsert: true }).catch(() => {});
        }
    }
    // Refresh the summary shortly after startup and then every few hours (people joining / leaving staff)
    setTimeout(() => scheduleSummary(0), 3 * 60 * 1000);
    setInterval(() => scheduleSummary(0), 6 * 60 * 60 * 1000).unref?.();

    // ─────────────────────────── Router ───────────────────────────
    async function handle(req, res) {
        const url = new URL(req.url, BASE_URL);
        const p = url.pathname;

        if (p === '/health') return send(res, 200, { ok: true });

        // Server name + logo + banner for the page (public — the same things anyone sees in the Discord invite)
        if (p === '/logo.jpg' && LOGO) {
            res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
            return res.end(LOGO);
        }
        if (p === '/brand') {
            const guild = client.guilds.cache.get(ALLIANCE_GUILD_ID);
            return send(res, 200, {
                name: guild?.name || 'Kavià',
                icon: LOGO ? '/logo.jpg' : guild?.iconURL({ size: 256 }) || null,
                banner: guild?.bannerURL({ size: 1024 }) || (LOGO ? '/logo.jpg' : null),
                art: !!LOGO
            }, { 'Cache-Control': 'public, max-age=300' });
        }

        // Login with Discord
        if (p === '/login') {
            if (!CLIENT_SECRET) return send(res, 500, setupPage());
            const state = crypto.randomBytes(16).toString('hex');
            const q = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'code', scope: 'identify', state, prompt: 'none' });
            return redirect(res, `https://discord.com/oauth2/authorize?${q}`, { 'Set-Cookie': cookie('kd_state', state, 600) });
        }
        if (p === '/callback') {
            const code = url.searchParams.get('code');
            const state = url.searchParams.get('state');
            if (!code || !state || state !== cookies(req).kd_state) return redirect(res, '/?error=login');
            try {
                const tok = await fetch('https://discord.com/api/oauth2/token', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI })
                }).then(r => r.json());
                if (!tok.access_token) throw new Error(tok.error_description || tok.error || 'no token');
                const me = await fetch('https://discord.com/api/users/@me', { headers: { Authorization: `Bearer ${tok.access_token}` } }).then(r => r.json());
                if (!me.id) throw new Error('no user');
                accessCache.delete(me.id);
                const access = await getAccess(me.id);
                if (!access) {
                    console.log(`[dashboard] Login refused for ${me.username} (${me.id}) — not staff`);
                    return redirect(res, '/?error=denied', { 'Set-Cookie': cookie('kd_state', '', 0) });
                }
                console.log(`[dashboard] ${access.tag} logged in${access.leadership ? ' (leadership)' : ''}`);
                return redirect(res, '/', { 'Set-Cookie': [cookie('kd_session', makeSession(me.id), SESSION_DAYS * 86400), cookie('kd_state', '', 0)] });
            } catch (err) {
                console.error('[dashboard] Login failed:', err.message);
                return redirect(res, '/?error=login');
            }
        }
        if (p === '/logout') return redirect(res, '/', { 'Set-Cookie': cookie('kd_session', '', 0) });

        if (!p.startsWith('/api/')) return send(res, 200, PAGE);

        // ── Everything under /api needs a login ──
        const session = readSession(cookies(req).kd_session);
        const me = session ? await getAccess(session.uid) : null;
        if (!me) return fail(res, 401, 'Not logged in');

        const parts = p.split('/').filter(Boolean).slice(1).map(decodeURIComponent); // after 'api'
        const lead = () => me.leadership;
        const sameSite = () => !((req.headers.origin && req.headers.origin !== new URL(BASE_URL).origin) || req.headers['x-kavia'] !== '1');

        if (parts[0] === 'me' && req.method === 'GET') {
            recordVisit(me).catch(err => console.error('[dashboard usage]', err.message));
            return send(res, 200, me);
        }

        // ── Allied reps: only /api/rep/* and their own bridge sessions ──
        if (parts[0] === 'rep') {
            if (!me.rep) return fail(res, 403, 'This part is for allied reps.');
            let body = {};
            if (req.method === 'POST') {
                if (!sameSite()) return fail(res, 403, 'Blocked');
                body = await readBody(req, parts[1] === 'topost' ? 12 * 1024 * 1024 : 20000);
            }
            return repApi.handle(req, res, me, parts.slice(1), url, body, send, fail);
        }
        if (!me.staff && parts[0] !== 'session') return fail(res, 403, 'Staff only');

        if (req.method === 'GET') {
            if (parts[0] === 'me') return send(res, 200, me);
            if (parts[0] === 'overview') return send(res, 200, await apiOverview());
            if (parts[0] === 'alliances' && parts.length === 1) return send(res, 200, await apiAlliances());
            if (parts[0] === 'alliances' && parts.length === 2) {
                const data = await apiAlliance(parts[1]);
                return data ? send(res, 200, data) : fail(res, 404, 'Alliance not found');
            }
            if (parts[0] === 'rep-activity') return send(res, 200, await apiRepActivity());
            if (parts[0] === 'staff-pay') return lead() ? send(res, 200, await apiStaffPay()) : fail(res, 403, 'Leadership only');
            if (parts[0] === 'staff-bot') return lead() ? send(res, 200, await apiStaffBot()) : fail(res, 403, 'Leadership only');

            // ── Bridge: every slash command, forms, members, live sessions ──
            if (parts[0] === 'commands' && !parts[1]) {
                const list = [...client.commands.values()].filter(c => c.data).map(c => {
                    const d = bridge.toJSON(c.data);
                    const leadOnly = !staffCommands.has(d.name);
                    const allianceOpt = (d.options || []).find(o => o.type === 3 && ['group_name', 'alliance', 'alliance_name', 'group'].includes(o.name))?.name || null;
                    return { name: d.name, description: d.description, leadOnly, canUse: me.leadership || !leadOnly, allianceOpt };
                }).sort((a, b) => a.name.localeCompare(b.name));
                return send(res, 200, list);
            }
            if (parts[0] === 'commands' && parts[1]) {
                const cmd = client.commands.get(parts[1]);
                if (!cmd?.data) return fail(res, 404, 'Unknown command');
                if (!canRun(me, parts[1])) return fail(res, 403, 'This command needs Leadership Perms.');
                const data = bridge.toJSON(cmd.data);
                const opt = o => ({ name: o.name, type: o.type, description: o.description, required: !!o.required, choices: o.choices || null, autocomplete: !!o.autocomplete, max_length: o.max_length || null, min_value: o.min_value ?? null, max_value: o.max_value ?? null, channel_types: o.channel_types || null });
                return send(res, 200, {
                    name: data.name, description: data.description, needsChannel: NEEDS_CHANNEL.has(data.name),
                    options: (data.options || []).map(o => o.type === 1 ? { ...opt(o), options: (o.options || []).map(opt) } : opt(o))
                });
            }
            if (parts[0] === 'autocomplete') {
                const c = url.searchParams.get('command');
                if (!client.commands.get(c) || !canRun(me, c)) return send(res, 200, []);
                return send(res, 200, await bridge.autocomplete(client, await memberOf(me), c, url.searchParams.get('option'), url.searchParams.get('q') || '', url.searchParams.get('sub') || null));
            }
            if (parts[0] === 'members') {
                const q = (url.searchParams.get('q') || '').toLowerCase().trim();
                const guild = client.guilds.cache.get(ALLIANCE_GUILD_ID);
                if (!guild || q.length < 1) return send(res, 200, []);
                const hits = guild.members.cache.filter(m => !m.user.bot && (
                    m.displayName.toLowerCase().includes(q) || m.user.username.toLowerCase().includes(q) || m.id === q))
                    .first(20).map(m => ({ id: m.id, name: m.displayName, tag: m.user.tag, avatar: m.displayAvatarURL({ size: 64 }) }));
                return send(res, 200, hits);
            }
            if (parts[0] === 'guild-meta') {
                const guild = client.guilds.cache.get(ALLIANCE_GUILD_ID);
                return send(res, 200, {
                    roles: guild ? guild.roles.cache.filter(r => !r.managed && r.id !== guild.id).sort((a, b) => b.position - a.position).map(r => ({ id: r.id, name: r.name })) : [],
                    channels: guild ? guild.channels.cache.filter(c => c.isTextBased?.() && !c.isThread?.()).sort((a, b) => a.rawPosition - b.rawPosition).map(c => ({ id: c.id, name: c.name })) : []
                });
            }
            if (parts[0] === 'session' && parts[1]) {
                const sess = bridge.getSession(parts[1], me.id);
                return sess ? send(res, 200, await decorate(bridge.viewOf(sess))) : fail(res, 404, 'This expired — start again.');
            }
            if (parts[0] === 'mirror') {
                const m = await mirrorMessage(me, url.searchParams.get('channel'), url.searchParams.get('message'));
                return m.error ? fail(res, m.status, m.error) : send(res, 200, await decorate(messageView(m.message)));
            }
            if (parts[0] === 'pay-cards') {
                if (!lead()) return fail(res, 403, 'Leadership only');
                const ch = await client.channels.fetch(PAY_REVIEW_CHANNEL_ID).catch(() => null);
                if (!ch) return send(res, 200, { cards: [] });
                const msgs = await ch.messages.fetch({ limit: 100 }).catch(() => null);
                const cards = [...(msgs?.values() || [])]
                    .filter(m => m.author.id === client.user.id && m.components.some(r => r.components.some(c => c.customId?.startsWith('pay_') && !c.disabled)))
                    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
                    .map(messageView);
                return send(res, 200, await decorate({ cards }));
            }
            return fail(res, 404, 'Not found');
        }

        if (req.method === 'POST') {
            // Only accept requests made by our own page
            const origin = req.headers.origin;
            if ((origin && origin !== new URL(BASE_URL).origin) || req.headers['x-kavia'] !== '1') return fail(res, 403, 'Blocked');
            const body = await readBody(req);
            let r = null;
            if (parts[0] === 'alliances' && parts[2] === 'notes' && parts.length === 3) r = await addNote(me, parts[1], body.text);
            else if (parts[0] === 'alliances' && parts[2] === 'notes' && parts[4] === 'remove') r = lead() ? await removeNote(me, parts[1], parts[3]) : { status: 403, error: 'Removing notes needs Leadership Perms.' };
            else if (parts[0] === 'rep-left' && parts[2] === 'aware') r = await alertAware(me, parts[1]);
            else if (parts[0] === 'rep-left' && parts[2] === 'remove') r = lead() ? await alertRemove(me, parts[1]) : { status: 403, error: 'Removing a rep needs Leadership Perms.' };
            else if (parts[0] === 'run') {
                const name = String(body.command || '');
                if (!client.commands.get(name)) r = { status: 404, error: 'Unknown command' };
                else if (!canRun(me, name)) r = { status: 403, error: 'This command needs Leadership Perms.' };
                else if (NEEDS_CHANNEL.has(name) && !body.channelId) r = { status: 400, error: 'Pick the channel to post it in.' };
                else {
                    const member = await memberOf(me);
                    const channelId = /^\d+$/.test(String(body.channelId || '')) ? String(body.channelId) : null;
                    console.log(`[dashboard] ${me.tag} ran /${name}${body.values?.__sub ? ' ' + body.values.__sub : ''}${channelId ? ` in #${client.channels.cache.get(channelId)?.name || channelId}` : ''}`);
                    const sess = await bridge.runCommand(client, member, name, body.values || {}, channelId);
                    return send(res, 200, await decorate(bridge.viewOf(sess)));
                }
            }
            else if (parts[0] === 'session' && parts[1] && (parts[2] === 'click' || parts[2] === 'modal')) {
                const sess = bridge.getSession(parts[1], me.id);
                if (!sess) r = { status: 404, error: 'This expired — start again.' };
                else if (sess.running) r = { status: 409, error: 'Still working on the last step — give it a second.' };
                else {
                    sess.member = await memberOf(me);
                    try {
                        if (parts[2] === 'click') await bridge.clickWebMessage(sess, body.messageKey, body.customId, body.values);
                        else await bridge.submitModal(sess, body.values || {});
                    } catch (err) { return fail(res, 400, err.message); }
                    return send(res, 200, await decorate(bridge.viewOf(sess)));
                }
            }
            else if (parts[0] === 'mirror' && parts[1] === 'click') {
                const m = await mirrorMessage(me, body.channelId, body.messageId);
                if (m.error) r = { status: m.status, error: m.error };
                else {
                    try {
                        console.log(`[dashboard] ${me.tag} pressed ${body.customId}`);
                        const sess = await bridge.clickRealMessage(client, await memberOf(me), m.message, body.customId, body.values);
                        return send(res, 200, await decorate(bridge.viewOf(sess)));
                    } catch (err) { return fail(res, 400, err.message); }
                }
            }
            if (!r) return fail(res, 404, 'Not found');
            return r.ok ? send(res, 200, r) : fail(res, r.status || 400, r.error);
        }
        return fail(res, 405, 'Method not allowed');
    }

    function setupPage() {
        return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kavià Dashboard — setup</title>
<body style="font-family:system-ui;background:#16131c;color:#eee;padding:24px;max-width:640px;margin:auto;line-height:1.5">
<h2>☕ Dashboard isn't set up yet</h2><p>Add <b>DISCORD_CLIENT_SECRET</b> to the bot's Railway variables, and add this redirect in the Discord Developer Portal → OAuth2 → Redirects:</p>
<pre style="background:#000;padding:12px;border-radius:8px;white-space:pre-wrap">${REDIRECT_URI}</pre></body>`;
    }

    const server = http.createServer((req, res) => {
        handle(req, res).catch(err => {
            console.error('[dashboard] Error:', err);
            if (!res.headersSent) fail(res, 500, 'Something went wrong');
        });
    });
    server.listen(PORT, '0.0.0.0', () => console.log(`🖥️ Dashboard running on port ${PORT} — ${BASE_URL}${CLIENT_SECRET ? '' : ' (needs DISCORD_CLIENT_SECRET)'}`));
    server.on('error', err => console.error('[dashboard] Server error:', err.message));
    return server;
};
