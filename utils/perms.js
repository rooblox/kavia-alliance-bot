const { PermissionFlagsBits } = require('discord.js');
const { BotConfig } = require('../db');

// ══════════════════════════════════════════════════════════════
//  Bot permission roles
//  • Staff Perms      → staff commands, staff pings
//  • Leadership Perms → every command, leadership pings and buttons
//  The bot creates both roles, remembers their IDs, moves people over from the old
//  "bot perms" role once, then deletes it. Only ownership can give out Leadership Perms.
// ══════════════════════════════════════════════════════════════

const ALLIANCE_GUILD_ID       = '1385081586285940796';
const OLD_BOT_PERMS_ROLE_ID   = '1485100238715883720';
const PR_STAFF_ROLE_ID        = '1417981534421520515';                          // [PR] | Staff Role — also counts as staff
const OLD_LEADERSHIP_ROLE_IDS = ['1449021407282593937', '1417862070308700231'];  // moved to Leadership Perms once
const OWNERSHIP_ROLE_IDS      = ['1417861483899130007', '1417861802640937072'];  // only these can give Leadership Perms

const ROLE_DEFS = {
    staff:      { name: 'Staff Perms',      color: 0x3498DB, key: 'role_staff_perms' },
    leadership: { name: 'Leadership Perms', color: 0x9B59B6, key: 'role_leadership_perms' }
};

const ids = { staff: null, leadership: null };

const staffPermsId = () => ids.staff;
const leadershipPermsId = () => ids.leadership;

function isLeadership(member) {
    if (!member?.roles?.cache) return false;
    return (!!ids.leadership && member.roles.cache.has(ids.leadership)) ||
        !!member.permissions?.has?.(PermissionFlagsBits.Administrator);
}

function isStaff(member) {
    if (!member?.roles?.cache) return false;
    return isLeadership(member) ||
        (!!ids.staff && member.roles.cache.has(ids.staff)) ||
        member.roles.cache.has(PR_STAFF_ROLE_ID);
}

function isOwnership(member) {
    return !!member && (member.id === member.guild?.ownerId || OWNERSHIP_ROLE_IDS.some(id => member.roles?.cache?.has(id)));
}

// On startup: load the saved role IDs, make sure both roles exist (create them if not)
async function setupPermRoles(client) {
    const guild = client.guilds.cache.get(ALLIANCE_GUILD_ID) || await client.guilds.fetch(ALLIANCE_GUILD_ID).catch(() => null);
    if (!guild) return console.error('[perms] Alliance hub not found');
    await guild.roles.fetch().catch(() => {});

    for (const [tier, def] of Object.entries(ROLE_DEFS)) {
        const saved = await BotConfig.findOne({ key: def.key }).lean().catch(() => null);
        let role = saved?.value && guild.roles.cache.get(saved.value);
        if (!role) role = guild.roles.cache.find(r => r.name === def.name);
        if (!role) {
            role = await guild.roles.create({
                name: def.name,
                color: def.color,
                mentionable: true,
                permissions: [],
                reason: 'Bot permission role (replaces bot perms)'
            }).catch(err => { console.error(`[perms] Couldn't create ${def.name}:`, err.message); return null; });
            if (role) console.log(`✅ Created role ${def.name} (${role.id})`);
        }
        if (role) {
            ids[tier] = role.id;
            if (saved?.value !== role.id) {
                await BotConfig.updateOne({ key: def.key }, { value: role.id }, { upsert: true }).catch(() => {});
            }
        }
    }
    console.log(`✅ Permission roles: Staff Perms ${ids.staff || 'missing'}, Leadership Perms ${ids.leadership || 'missing'}`);
}

// One time: move everyone from the old bot perms role (→ Staff Perms) and the old leadership
// roles (→ Leadership Perms), then delete bot perms. Needs the member list loaded.
async function migrateOldBotPerms(guild) {
    const done = await BotConfig.findOne({ key: 'perm_migration_done' }).lean().catch(() => null);
    if (done?.value) return;
    if (!ids.staff || !ids.leadership) return console.error('[perms] Migration skipped — new roles missing');

    const failures = [];
    const movedStaff = [];
    const movedLeaders = [];

    const oldRole = guild.roles.cache.get(OLD_BOT_PERMS_ROLE_ID);
    for (const [, m] of guild.members.cache) {
        if (m.user.bot) continue;
        if (oldRole && m.roles.cache.has(OLD_BOT_PERMS_ROLE_ID) && !m.roles.cache.has(ids.staff)) {
            await m.roles.add(ids.staff, 'Moved from bot perms').then(() => movedStaff.push(m.user.tag))
                .catch(err => failures.push(`${m.user.tag}: ${err.message}`));
        }
        if (OLD_LEADERSHIP_ROLE_IDS.some(id => m.roles.cache.has(id)) && !m.roles.cache.has(ids.leadership)) {
            await m.roles.add(ids.leadership, 'Has a leadership role').then(() => movedLeaders.push(m.user.tag))
                .catch(err => failures.push(`${m.user.tag}: ${err.message}`));
        }
    }

    console.log(`[perms] Gave Staff Perms to ${movedStaff.length}: ${movedStaff.join(', ') || 'nobody'}`);
    console.log(`[perms] Gave Leadership Perms to ${movedLeaders.length}: ${movedLeaders.join(', ') || 'nobody'}`);

    if (failures.length) {
        console.error(`[perms] ${failures.length} role change(s) failed — keeping bot perms for now, will retry next restart:\n  ${failures.join('\n  ')}`);
        return;
    }

    if (oldRole) {
        const holders = oldRole.members.map(m => m.user.tag);
        console.log(`[perms] Deleting old bot perms role. It was held by: ${holders.join(', ') || 'nobody'}`);
        await oldRole.delete('Replaced by Staff Perms and Leadership Perms').catch(err => {
            console.error('[perms] Couldn\'t delete bot perms:', err.message);
        });
    }
    await BotConfig.updateOne({ key: 'perm_migration_done' }, { value: new Date().toISOString() }, { upsert: true }).catch(() => {});
    console.log('✅ Bot perms migration complete');
}

module.exports = {
    staffPermsId, leadershipPermsId, isStaff, isLeadership, isOwnership,
    setupPermRoles, migrateOldBotPerms,
    OWNERSHIP_ROLE_IDS, PR_STAFF_ROLE_ID
};
