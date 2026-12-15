const {
    SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, StringSelectMenuBuilder,
    ButtonBuilder, ButtonStyle
} = require('discord.js');

// ── Which category each command shows under in /help ──
// Commands not listed here still appear automatically under "Other".
const CATEGORIES = [
    { key: 'alliances', name: '🤝 Alliances', commands: ['alliance-add', 'alliance-edit', 'alliance-list', 'alliance-list-post', 'alliance-stats', 'alliance-history', 'alliance-notes', 'migrate-to-teams', 'sendteamlinks'] },
    { key: 'reps', name: '👥 Reps', commands: ['rep-lookup', 'rep-request', 'rep-swap', 'rep-retire', 'role-sync', 'manual-verify'] },
    { key: 'discipline', name: '⚖️ Discipline & Safety', commands: ['alliance-discipline', 'alliance-strikes', 'warn', 'blacklist-check', 'roblox-group-blacklist', 'audit-log'] },
    { key: 'checkins', name: '📋 Check-ins & Messaging', commands: ['checkin', 'topost', 'sendall', 'sendsome', 'message', 'dm', 'event-request'] },
    { key: 'content', name: '📅 QOTD & Awareness', commands: ['qotd', 'qotd-remove', 'awareness'] },
    { key: 'training', name: '🎓 Training', commands: ['starttraining', 'endtraining', 'trainingstatus'] },
    { key: 'staff', name: '💰 Staff & Pay', commands: ['pay-calculate', 'staff-activity', 'leaderboard'] },
    { key: 'utility', name: '🛠️ Utility', commands: ['help', 'ping', 'status', 'health-check', 'fix-channel-perms'] }
];
const OTHER = { key: 'other', name: '📦 Other', commands: [] };

const OPTION_TYPES = { 3: 'text', 4: 'number', 5: 'true/false', 6: 'user', 7: 'channel', 8: 'role', 9: 'user/role', 10: 'number', 11: 'file' };
const COLOR = 0x9B59B6;

// Group the bot's loaded commands into categories (unlisted ones go to "Other")
function getCategories(client) {
    const loaded = [...client.commands.values()].map(c => c.data.toJSON());
    const byName = new Map(loaded.map(c => [c.name, c]));
    const used = new Set();

    const cats = CATEGORIES.map(cat => {
        const cmds = cat.commands.filter(n => byName.has(n)).map(n => { used.add(n); return byName.get(n); });
        return { ...cat, cmds };
    });
    const others = loaded.filter(c => !used.has(c.name)).sort((a, b) => a.name.localeCompare(b.name));
    cats.push({ ...OTHER, cmds: others });
    return cats.filter(c => c.cmds.length);
}

// "/alliance-edit group_name:<text> [their_rep_1:<user>]"
function usageLine(prefix, options = []) {
    const parts = options.map(o => {
        const t = `${o.name}:<${OPTION_TYPES[o.type] || 'value'}>`;
        return o.required ? t : `[${t}]`;
    });
    return `\`${[prefix, ...parts].join(' ')}\``;
}

// Every way to run a command (one line per subcommand)
function usageLines(cmd) {
    const opts = cmd.options || [];
    const subs = opts.filter(o => o.type === 1);
    const groups = opts.filter(o => o.type === 2);
    if (!subs.length && !groups.length) return [{ usage: usageLine(`/${cmd.name}`, opts), description: null, options: opts }];

    const lines = [];
    for (const s of subs) lines.push({ usage: usageLine(`/${cmd.name} ${s.name}`, s.options), description: s.description, options: s.options || [] });
    for (const g of groups) {
        for (const s of g.options || []) {
            lines.push({ usage: usageLine(`/${cmd.name} ${g.name} ${s.name}`, s.options), description: s.description, options: s.options || [] });
        }
    }
    return lines;
}

function truncate(text, max) {
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

// Overview: every category with its commands and one-line descriptions
function overviewEmbed(cats) {
    const total = cats.reduce((n, c) => n + c.cmds.length, 0);
    const embed = new EmbedBuilder()
        .setTitle('📖 Alliance Bot — Command Help')
        .setDescription(
            `There are **${total}** commands. Pick a category below for details and how to use each one,\n` +
            `or use \`/help command:<name>\` to look up a single command.\n\n🎯 Press **Practice** to try real situations as a quiz — nothing actually runs.`
        )
        .setColor(COLOR)
        .setFooter({ text: 'Only you can see this • Kavià Café Alliance Bot' });

    // Discord caps an embed at 6000 characters — if descriptions don't fit, list names only
    const withDescriptions = cats.map(cat => cat.cmds.map(c => `**/${c.name}** — ${c.description}`).join('\n'));
    const totalLength = withDescriptions.reduce((n, v) => n + Math.min(v.length, 1024), 0) + 600;
    cats.forEach((cat, i) => {
        const value = totalLength < 5800 ? withDescriptions[i] : cat.cmds.map(c => `\`/${c.name}\``).join(' ');
        embed.addFields({ name: cat.name, value: truncate(value, 1024) });
    });
    return embed;
}

// One category: each command with its usage
function categoryEmbed(cat) {
    const embed = new EmbedBuilder()
        .setTitle(`${cat.name} — Commands`)
        .setColor(COLOR)
        .setFooter({ text: '<required>  [optional] • Use /help command:<name> for full details' });

    for (const cmd of cat.cmds.slice(0, 25)) {
        const lines = usageLines(cmd).map(l => l.description ? `${l.usage}\n↳ ${l.description}` : l.usage);
        embed.addFields({ name: `/${cmd.name} — ${truncate(cmd.description, 200)}`, value: truncate(lines.join('\n'), 1024) });
    }
    return embed;
}

// One command in full: every subcommand and what each option means
function commandEmbed(cmd, catName) {
    const embed = new EmbedBuilder()
        .setTitle(`/${cmd.name}`)
        .setDescription(`${cmd.description}${catName ? `\n\nCategory: **${catName}**` : ''}`)
        .setColor(COLOR)
        .setFooter({ text: '<required>  [optional]' });

    for (const line of usageLines(cmd).slice(0, 25)) {
        const optionLines = (line.options || []).map(o =>
            `• **${o.name}**${o.required ? ' *(required)*' : ''} — ${o.description}`);
        const value = [line.description ? `↳ ${line.description}` : null, ...optionLines].filter(Boolean).join('\n') || 'No options — just run it.';
        embed.addFields({ name: truncate(line.usage.replace(/`/g, ''), 256), value: truncate(value, 1024) });
    }
    return embed;
}

function categoryMenu(cats, selectedKey = null) {
    return new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
            .setCustomId('help_category')
            .setPlaceholder('📂 Pick a category for details...')
            .addOptions([
                { label: '📖 Overview (all commands)', value: '__overview__', default: selectedKey === null },
                ...cats.map(c => ({
                    label: c.name,
                    value: c.key,
                    description: `${c.cmds.length} command${c.cmds.length === 1 ? '' : 's'}`,
                    default: c.key === selectedKey
                }))
            ])
    );
}


// ══════════════════════════════════════════════════════════════
//  🎯 PRACTICE — scenario quiz. Nothing here runs a real command.
//  Each scenario: pick the right command, then the right option(s).
//  Wrong picks explain why and let you try again.
// ══════════════════════════════════════════════════════════════
const SCENARIOS = [
    // ── 👥 Reps ──
    {
        cat: 'reps',
        text: '**Bliss Bakehouse** has 1 rep registered. Their second rep, **@Mia**, just got approved. Add her as their 2nd rep.',
        steps: [
            { q: 'Which command do you use?', choices: [
                { label: '/alliance-edit', correct: true, why: '`/alliance-edit` updates an alliance\'s reps, links, roles, channel and team.' },
                { label: '/rep-swap', why: '`/rep-swap` *replaces* an existing rep. Bliss Bakehouse still wants their current rep.' },
                { label: '/rep-request', why: '`/rep-request` asks **Kavià staff** to volunteer as reps for an alliance — it doesn\'t add the alliance\'s own reps.' },
                { label: '/alliance-add', why: '`/alliance-add` creates a brand-new alliance. Bliss Bakehouse already exists.' }
            ] },
            { q: 'Which option do you fill in?', choices: [
                { label: 'their_rep_2', correct: true, why: 'Fill only the empty slot. The other rep stays as they are.' },
                { label: 'their_rep_1', why: 'Slot 1 is already taken by their current rep — filling it would replace them.' },
                { label: 'our_rep_2', why: '`our_rep` options are **Kavià\'s** reps for that alliance, not theirs.' }
            ] }
        ],
        answer: '/alliance-edit group_name:Bliss Bakehouse their_rep_2:@Mia',
        tip: 'Only fill in the slot you\'re changing — anything you leave blank stays the same. Mia gets the alliance role and Allied Reps role automatically.'
    },
    {
        cat: 'reps',
        text: '**Tsuki Cafe** tells you their rep **@Coco** left their group. **@Ren** is taking her place.',
        steps: [
            { q: 'Which command is quickest?', choices: [
                { label: '/rep-swap', correct: true, why: '`/rep-swap` replaces one of their reps with another in one step and posts a swap notice in their channel.' },
                { label: '/rep-retire', why: '`/rep-retire` is for **Kavià** staff who stop being reps — not an alliance\'s own reps.' },
                { label: '/role-sync', why: '`/role-sync` only checks/fixes roles. It doesn\'t change who the reps are.' }
            ] },
            { q: 'What do you fill in?', choices: [
                { label: 'old_rep: @Coco and new_rep: @Ren', correct: true, why: 'Old rep out, new rep in — the bot moves the roles over too.' },
                { label: 'new_rep: @Ren only', why: 'Both are required — the bot needs to know which rep Ren replaces.' },
                { label: 'old_rep: @Ren and new_rep: @Coco', why: 'That\'s backwards — it would try to remove Ren and add Coco.' }
            ] }
        ],
        answer: '/rep-swap group_name:Tsuki Cafe old_rep:@Coco new_rep:@Ren',
        tip: 'Coco loses the alliance role and Allied Reps role, Ren gets them, and Tsuki Cafe\'s channel gets a 🔄 Representative Swap notice.'
    },
    {
        cat: 'reps',
        text: '**@Sam**, a Kavià staff member, resigned. Sam was a Kavià rep for 3 different alliances.',
        steps: [
            { q: 'Which command handles all 3 alliances at once?', choices: [
                { label: '/rep-retire', correct: true, why: '`/rep-retire` removes a Kavià rep from every alliance they were on and lets those alliances know.' },
                { label: '/alliance-edit', why: 'That works one alliance at a time — you\'d have to run it 3 times, and it doesn\'t notify them.' },
                { label: '/rep-swap', why: '`/rep-swap` is for an alliance\'s **own** reps, not Kavià\'s.' }
            ] }
        ],
        answer: '/rep-retire rep:@Sam reason:Resigned',
        tip: 'The reason is optional and only shows in the staff log — alliances don\'t see it. Afterwards, use /rep-request to find new Kavià reps for those alliances.'
    },
    {
        cat: 'reps',
        text: 'Someone in the hub, **@Jay**, says they\'re a rep — but you don\'t know which alliance.',
        steps: [
            { q: 'How do you find out?', choices: [
                { label: '/rep-lookup', correct: true, why: '`/rep-lookup` shows which alliance(s) a Discord user represents.' },
                { label: '/alliance-list', why: 'That lists every alliance — you\'d have to read through all of them to find Jay.' },
                { label: '/blacklist-check', why: 'That checks the blacklist, not which alliance they rep.' }
            ] }
        ],
        answer: '/rep-lookup user:@Jay',
        tip: 'If it shows nothing, Jay isn\'t registered as a rep anywhere — check with the alliance before adding them.'
    },
    {
        cat: 'reps',
        text: 'A few reps say they can\'t see their alliance channel. You suspect some roles are missing.',
        steps: [
            { q: 'Which command checks every rep\'s roles?', choices: [
                { label: '/role-sync', correct: true, why: '`/role-sync` compares every rep against the roles they should have.' },
                { label: '/fix-channel-perms', why: 'That adds the viewer role to channels — it doesn\'t check each rep\'s roles.' },
                { label: '/health-check', why: 'Health check looks at alliances overall, not each rep\'s roles.' }
            ] },
            { q: 'What should you do first?', choices: [
                { label: 'Run it with fix left off', correct: true, why: 'Report-only first, so you can see what\'s wrong before anything changes.' },
                { label: 'Run it with fix: True straight away', why: 'That changes roles before you\'ve seen the list. Check the report first, then fix.' }
            ] }
        ],
        answer: '/role-sync   →  then  /role-sync fix:True',
        tip: 'Read the report, and if the mismatches look right, run it again with fix:True to correct them.'
    },

    // ── ⚖️ Discipline & Safety ──
    {
        cat: 'discipline',
        text: 'Leadership decided **Kesten** gets their **first strike** for not answering the check-in within 48 hours.',
        steps: [
            { q: 'Which command do you use?', choices: [
                { label: '/alliance-discipline', correct: true, why: '`/alliance-discipline` gives strikes, terminations, blacklists and removes strikes.' },
                { label: '/warn', why: 'A warning **doesn\'t count** toward strikes. Leadership asked for a strike.' },
                { label: '/alliance-strikes', why: 'That only **views** strikes — it can\'t add one.' }
            ] },
            { q: 'Which action?', choices: [
                { label: 'Strike 1', correct: true, why: 'It\'s their first strike.' },
                { label: 'Strike 2', why: 'They don\'t have a strike yet, so this would be Strike 1.' },
                { label: 'Termination', why: 'Termination ends the alliance — far too much for a first strike.' }
            ] }
        ],
        answer: '/alliance-discipline group_name:Kesten action:Strike 1 reason:No check-in response within 48 hours',
        tip: 'Add notes/evidence (like a screenshot link) and approved_by when you have them — they show up in /alliance-history later.'
    },
    {
        cat: 'discipline',
        text: '**Scoopz** forgot to post our ad once. Leadership wants a friendly heads-up that **doesn\'t** count as a strike.',
        steps: [
            { q: 'Which command?', choices: [
                { label: '/warn', correct: true, why: '`/warn` is a lightweight warning that doesn\'t count toward strikes.' },
                { label: '/alliance-discipline', why: 'Everything there is a strike or worse. This should only be a warning.' },
                { label: '/alliance-notes', why: 'A note is internal only — the alliance never sees it.' }
            ] }
        ],
        answer: '/warn group_name:Scoopz reason:Missed posting our ad this week',
        tip: 'Warnings show up in /audit-log (filter type: Warnings), so repeat issues are easy to spot.'
    },
    {
        cat: 'discipline',
        text: '**Cove** got Strike 2 by mistake — it was meant for a different alliance.',
        steps: [
            { q: 'Which command?', choices: [
                { label: '/alliance-discipline', correct: true, why: 'Removing a strike is one of the actions in `/alliance-discipline`.' },
                { label: '/alliance-strikes', why: 'That only shows strikes — it can\'t remove them.' },
                { label: '/alliance-edit', why: '`/alliance-edit` doesn\'t touch strikes.' }
            ] },
            { q: 'Which action?', choices: [
                { label: 'Remove Strike', correct: true, why: 'That takes a strike off their record.' },
                { label: 'Strike 1', why: 'That would add another strike, not remove one.' }
            ] },
            { q: 'Which other option is required for removing?', choices: [
                { label: 'strike_number', correct: true, why: 'The bot needs to know which strike to remove.' },
                { label: 'rank', why: '`rank` only shows in DMs for terminations and blacklists.' },
                { label: 'follow_up', why: 'Optional — not needed to remove a strike.' }
            ] }
        ],
        answer: '/alliance-discipline group_name:Cove action:Remove Strike strike_number:2 reason:Given by mistake',
        tip: 'Not sure of the number? Check /alliance-strikes group_name:Cove first.'
    },
    {
        cat: 'discipline',
        text: 'A Roblox group has been raiding alliances. Leadership wants anyone in that group blocked from verifying.',
        steps: [
            { q: 'Which command?', choices: [
                { label: '/roblox-group-blacklist', correct: true, why: 'It blocks members of a Roblox group from verifying, and keeps watch for them weekly.' },
                { label: '/alliance-discipline', why: 'That disciplines alliances in our program, not outside Roblox groups.' },
                { label: '/blacklist-check', why: 'That only checks one Discord user against the blacklist.' }
            ] },
            { q: 'Which subcommand?', choices: [
                { label: 'add', correct: true, why: '`add` opens a form for the group ID, reason and optional expiry date.' },
                { label: 'list', why: '`list` only shows groups already blacklisted.' },
                { label: 'remove', why: '`remove` takes a group off the blacklist.' }
            ] }
        ],
        answer: '/roblox-group-blacklist add   →  fill in Group ID, reason, expiry (blank = permanent)',
        tip: 'The group ID is the number in the group\'s link: roblox.com/communities/**12345678**/...'
    },
    {
        cat: 'discipline',
        text: '**@Nova** wants to become a rep for a new alliance. Before approving, you want to make sure they\'re not blacklisted.',
        steps: [
            { q: 'Which command?', choices: [
                { label: '/blacklist-check', correct: true, why: '`/blacklist-check` checks a Discord user against the global alliance blacklist.' },
                { label: '/rep-lookup', why: 'That shows which alliances they rep — not whether they\'re blacklisted.' },
                { label: '/roblox-group-blacklist', why: 'That\'s for Roblox **groups**, not individual Discord users.' }
            ] }
        ],
        answer: '/blacklist-check user:@Nova',
        tip: 'Do this before adding any new rep with /alliance-edit.'
    },

    // ── 📋 Check-ins & Messaging ──
    {
        cat: 'checkins',
        text: 'A rep replied to the check-in with *"wait which questions?"* and the bot posted a **📋 Check-In Response Received** embed for staff.',
        steps: [
            { q: 'What do you do?', choices: [
                { label: 'Press ↩️ Not the Answers', correct: true, why: 'It resets that check-in so the bot waits for their real answers.' },
                { label: 'Press ✅ Confirm Response', why: 'That accepts it as their answers and closes the check-in.' },
                { label: 'Run /checkin again', why: 'That re-sends the check-in to **every** alliance.' }
            ] }
        ],
        answer: 'Press ↩️ Not the Answers on the staff embed',
        tip: 'If the rep deletes their confused message, the bot also withdraws the embed by itself.'
    },
    {
        cat: 'checkins',
        text: 'Every alliance needs to post our new ad, and you need to **track who has done it**.',
        steps: [
            { q: 'Which command?', choices: [
                { label: '/topost', correct: true, why: '`/topost` sends to every alliance and tracks who responds, with reminders up to 48 hours.' },
                { label: '/sendall', why: '`/sendall` has **no response tracking** — you couldn\'t see who posted.' },
                { label: '/message', why: '`/message` sends to just one channel.' }
            ] }
        ],
        answer: '/topost   →  press the button to write your message, then confirm',
        tip: 'Use /sendall for announcements that don\'t need a reply.'
    },
    {
        cat: 'checkins',
        text: 'You need to send an announcement to **Team 3\'s** alliances only.',
        steps: [
            { q: 'Which command?', choices: [
                { label: '/sendsome', correct: true, why: '`/sendsome` sends to specific alliances or a whole team.' },
                { label: '/sendall', why: 'That goes to **every** alliance, not just Team 3.' },
                { label: '/sendteamlinks', why: 'That sends alliance **links**, not an announcement.' }
            ] },
            { q: 'Which target?', choices: [
                { label: '👥 Team 3', correct: true, why: 'Sends to every alliance on Team 3.' },
                { label: '🎯 Select Specific Alliances', why: 'Works, but you\'d have to pick each Team 3 alliance by hand.' }
            ] }
        ],
        answer: '/sendsome type:📢 Message target:👥 Team 3',
        tip: 'Pick type 📊 Poll instead if you want them to vote.'
    },
    {
        cat: 'checkins',
        text: 'Leadership wants a quick **poll** in every alliance channel. No need to track replies.',
        steps: [
            { q: 'Which command?', choices: [
                { label: '/sendall', correct: true, why: '`/sendall` sends a message or poll to every alliance channel without tracking.' },
                { label: '/topost', why: '`/topost` tracks responses and sends reminders — too much for a quick poll.' },
                { label: '/checkin', why: '`/checkin` sends the fixed 5 check-in questions.' }
            ] },
            { q: 'Which type?', choices: [
                { label: '📊 Poll', correct: true, why: 'Lets them vote on options.' },
                { label: '📢 Message', why: 'That\'s a plain message — no voting.' }
            ] }
        ],
        answer: '/sendall type:📊 Poll',
        tip: 'For only some alliances or one team, use /sendsome instead.'
    },

    // ── 🤝 Alliances ──
    {
        cat: 'alliances',
        text: '**Ro-Fil-A** is moving from Team 2 to **Team 4**.',
        steps: [
            { q: 'Which command?', choices: [
                { label: '/alliance-edit', correct: true, why: '`/alliance-edit` has a `team` option that moves the alliance.' },
                { label: '/migrate-to-teams', why: 'That re-assigns **all** alliances based on channel categories — not for one move.' },
                { label: '/sendteamlinks', why: 'That just sends links.' }
            ] },
            { q: 'Which option?', choices: [
                { label: 'team: Team 4', correct: true, why: 'Moves their channel to Team 4\'s category and swaps their reps\' team roles.' },
                { label: 'group_name_new', why: 'That renames the alliance.' },
                { label: 'welcome_channel', why: 'That changes which channel is theirs — it doesn\'t move teams.' }
            ] }
        ],
        answer: '/alliance-edit group_name:Ro-Fil-A team:Team 4',
        tip: 'The move is posted in the team log automatically.'
    },
    {
        cat: 'alliances',
        text: '**Cove\'s** owner said they\'re on vacation. You want to note it and be **reminded in 1 week** to check in.',
        steps: [
            { q: 'Which command?', choices: [
                { label: '/alliance-notes', correct: true, why: 'Internal notes, with optional follow-up reminders.' },
                { label: '/warn', why: 'A warning is sent to the alliance — this is just an internal note.' },
                { label: '/alliance-history', why: 'That views history. It can\'t add anything.' }
            ] },
            { q: 'Which action and follow-up?', choices: [
                { label: 'Add Note + followup: In 1 week', correct: true, why: 'Saves the note and reminds you in a week.' },
                { label: 'Add Note + No follow-up', why: 'The note saves, but you won\'t get the reminder you wanted.' },
                { label: 'View Notes', why: 'That only shows existing notes.' }
            ] }
        ],
        answer: '/alliance-notes action:Add Note group_name:Cove note:Owner on vacation followup:In 1 week',
        tip: 'Remove an outdated note later with action:Remove Note and its number.'
    },
    {
        cat: 'alliances',
        text: 'Before deciding on discipline for **SkyBlue**, you want to see **everything** — past strikes *and* notes.',
        steps: [
            { q: 'Which command?', choices: [
                { label: '/alliance-history', correct: true, why: 'Shows the full history of strikes and notes together.' },
                { label: '/alliance-strikes', why: 'Strikes only — you\'d miss the notes.' },
                { label: '/alliance-stats', why: 'That\'s a dashboard for all alliances, not one alliance\'s history.' }
            ] }
        ],
        answer: '/alliance-history group_name:SkyBlue',
        tip: '/audit-log is the same idea across all alliances, with filters for type and team.'
    },

    // ── 📅 QOTD & Awareness ──
    {
        cat: 'content',
        text: 'The staff member who claimed **Wednesday\'s** QOTD can\'t do it anymore.',
        steps: [
            { q: 'Which command frees up the day?', choices: [
                { label: '/qotd-remove', correct: true, why: 'Removes someone from a QOTD day (or resets the whole week).' },
                { label: '/qotd', why: '`/qotd` posts or refreshes the schedule — it doesn\'t remove anyone.' },
                { label: '/awareness', why: 'That\'s the monthly awareness schedule.' }
            ] },
            { q: 'Which day option?', choices: [
                { label: 'Wednesday', correct: true, why: 'Just frees up Wednesday.' },
                { label: 'Reset Entire Week', why: 'That clears **everyone\'s** days, not just Wednesday.' }
            ] }
        ],
        answer: '/qotd-remove day:Wednesday',
        tip: 'Someone else can then claim Wednesday on the schedule.'
    },

    // ── 🎓 Training ──
    {
        cat: 'training',
        text: 'New staff member **@Lia** needs to learn how the Alliance Bot works.',
        steps: [
            { q: 'Which command?', choices: [
                { label: '/starttraining start', correct: true, why: 'Starts a training session for a user.' },
                { label: '/starttraining blast', why: '`blast` DMs **all** staff asking if they want training.' },
                { label: '/trainingstatus', why: 'That checks progress — it doesn\'t start training.' }
            ] },
            { q: 'Which training?', choices: [
                { label: 'Alliance Bot Training', correct: true, why: 'Covers the bot\'s commands.' },
                { label: 'Basic Training', why: 'That\'s general staff training, not bot-specific.' },
                { label: 'Intro to Mentorship', why: 'That\'s about mentoring.' }
            ] }
        ],
        answer: '/starttraining start training:Alliance Bot Training member:@Lia',
        tip: 'Check how they\'re doing with /trainingstatus member:@Lia.'
    },

    // ── 💰 Staff & Pay ──
    {
        cat: 'staff',
        text: 'During the pay review, you see **@Kai** was on LOA for 3 weeks this month.',
        steps: [
            { q: 'What do you press on Kai\'s pay card?', choices: [
                { label: '🏖️ Set LOA (0 Pay)', correct: true, why: 'LOA longer than 2 weeks means no pay this month — this sets it to 0 with the reason.' },
                { label: '➕ Add Deduction', why: 'You\'d have to work out the amount yourself — LOA has its own button.' },
                { label: '✅ Finalize & Send DMs', why: 'That sends everyone\'s pay DMs. Fix Kai\'s card first.' }
            ] }
        ],
        answer: 'Press 🏖️ Set LOA (0 Pay) on Kai\'s card',
        tip: 'Changed your mind? ✏️ Override Pay sets any amount and clears the LOA.'
    },
    {
        cat: 'staff',
        text: 'Pay is finalized. **@Eli\'s** username is in the Kavià group, but they joined 5 days ago — Roblox needs 14 days before a group payout.',
        steps: [
            { q: 'What do you use on the Finalize summary?', choices: [
                { label: '⏳ Not in group long enough', correct: true, why: 'Reminds you in 2 weeks to pay Eli, and tells Eli their payment date.' },
                { label: '🎮 Request Roblox username again', why: 'Eli\'s username is fine — they just need more time in the group.' },
                { label: '📨 Mark as Paid', why: 'Eli hasn\'t been paid yet. Waiting members get their date instead.' }
            ] }
        ],
        answer: 'Pick Eli in the ⏳ Not in group long enough dropdown',
        tip: 'The reminder survives restarts, and it has a ✅ Mark as Paid button for Eli when you pay them.'
    }
];

function shuffled(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

// Start (or restart) a practice run for a category — or every category when catKey is null
function newPractice(catKey) {
    const pool = SCENARIOS.filter(s => !catKey || s.cat === catKey);
    return {
        catKey,
        queue: shuffled(pool),
        index: 0,
        step: 0,
        order: null,          // shuffled choices for the current step
        wrong: new Set(),     // wrong labels tried on the current step
        missedThisOne: false,
        firstTry: 0,
        finished: false,
        feedback: null
    };
}

function practiceCatName(cats, catKey) {
    return catKey ? (CATEGORIES.find(c => c.key === catKey)?.name || 'Practice') : '🎲 All Categories';
}

function practiceEmbed(p, cats) {
    const sc = p.queue[p.index];
    const embed = new EmbedBuilder()
        .setTitle(`🎯 Practice — ${practiceCatName(cats, p.catKey)}`)
        .setColor(0xE67E22)
        .setFooter({ text: `Scenario ${p.index + 1} of ${p.queue.length} • Right first try: ${p.firstTry} • Nothing here runs for real` });

    const lines = [`**Scenario:** ${sc.text}`, ''];
    // Steps already answered
    for (let i = 0; i < p.step && i < sc.steps.length; i++) {
        const right = sc.steps[i].choices.find(c => c.correct);
        lines.push(`✅ ${sc.steps[i].q} → **${right.label}**`);
    }
    if (p.feedback) lines.push('', p.feedback);

    if (p.finished) {
        lines.push('', '**Here\'s the full command:**', `\`${sc.answer}\``, '', `💡 ${sc.tip}`);
    } else {
        lines.push('', `**${sc.steps[p.step].q}**`);
    }
    embed.setDescription(lines.join('\n').slice(0, 4096));
    return embed;
}

function practiceComponents(p) {
    const sc = p.queue[p.index];
    const last = p.index >= p.queue.length - 1;
    if (p.finished) {
        return [new ActionRowBuilder().addComponents(
            last
                ? new ButtonBuilder().setCustomId('help_again').setLabel('🔁 Practice Again').setStyle(ButtonStyle.Primary)
                : new ButtonBuilder().setCustomId('help_next').setLabel('▶ Next Scenario').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId('help_back').setLabel('📖 Back to Help').setStyle(ButtonStyle.Secondary)
        )];
    }
    if (!p.order) p.order = shuffled(sc.steps[p.step].choices);
    const answerRow = new ActionRowBuilder().addComponents(
        p.order.map((c, i) => new ButtonBuilder()
            .setCustomId(`help_ans_${i}`)
            .setLabel(c.label.slice(0, 80))
            .setStyle(p.wrong.has(c.label) ? ButtonStyle.Danger : ButtonStyle.Secondary)
            .setDisabled(p.wrong.has(c.label)))
    );
    const navRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('help_skip').setLabel(last ? '⏭ Show Answer' : '⏭ Skip').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('help_back').setLabel('📖 Back to Help').setStyle(ButtonStyle.Secondary)
    );
    return [answerRow, navRow];
}

// Handle a click on an answer button
function answerPractice(p, choiceIndex) {
    const sc = p.queue[p.index];
    const choice = p.order[choiceIndex];
    if (!choice) return;

    if (!choice.correct) {
        p.wrong.add(choice.label);
        p.missedThisOne = true;
        p.feedback = `❌ **${choice.label}** — ${choice.why}\nTry again!`;
        return;
    }

    p.feedback = `✅ **${choice.label}** — ${choice.why}`;
    p.step++;
    p.order = null;
    p.wrong = new Set();
    if (p.step >= sc.steps.length) {
        p.finished = true;
        if (!p.missedThisOne) p.firstTry++;
    }
}

function nextPractice(p) {
    p.index++;
    p.step = 0;
    p.order = null;
    p.wrong = new Set();
    p.missedThisOne = false;
    p.finished = false;
    p.feedback = null;
}

// Skip: reveal the answer for this scenario (counts as missed)
function skipPractice(p) {
    const sc = p.queue[p.index];
    p.step = sc.steps.length;
    p.finished = true;
    p.missedThisOne = true;
    p.order = null;
    p.feedback = '⏭ Skipped — here\'s how it\'s done:';
}

function practiceButtonRow(catKey) {
    const has = SCENARIOS.some(s => !catKey || s.cat === catKey);
    if (!has) return null;
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('help_practice')
            .setLabel(catKey ? '🎯 Practice This Category' : '🎯 Practice (all categories)')
            .setStyle(ButtonStyle.Success)
    );
}

function helpComponents(cats, catKey) {
    return [categoryMenu(cats, catKey), practiceButtonRow(catKey)].filter(Boolean);
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('help')
        .setDescription('See every bot command and how to use it')
        .addStringOption(option =>
            option.setName('command')
                .setDescription('Look up one command')
                .setAutocomplete(true)),

    async autocomplete(interaction) {
        const focused = interaction.options.getFocused().toLowerCase();
        const choices = [...interaction.client.commands.values()]
            .map(c => c.data.toJSON())
            .filter(c => c.name.includes(focused) || c.description.toLowerCase().includes(focused))
            .sort((a, b) => a.name.localeCompare(b.name))
            .slice(0, 25)
            .map(c => ({ name: truncate(`/${c.name} — ${c.description}`, 100), value: c.name }));
        await interaction.respond(choices).catch(() => {});
    },

    async execute(interaction, client) {
        const cats = getCategories(client);
        const lookup = interaction.options.getString('command')?.replace(/^\//, '').trim().toLowerCase();

        // ── Single command ──
        if (lookup) {
            const cat = cats.find(c => c.cmds.some(cmd => cmd.name === lookup));
            const cmd = cat?.cmds.find(c => c.name === lookup);
            if (!cmd) {
                return interaction.reply({ content: `❌ No command called **/${lookup}**. Try \`/help\` to see them all.`, ephemeral: true });
            }
            return interaction.reply({ embeds: [commandEmbed(cmd, cat.name)], ephemeral: true });
        }

        // ── Overview + category picker + practice ──
        const reply = await interaction.reply({
            embeds: [overviewEmbed(cats)],
            components: helpComponents(cats, null),
            ephemeral: true,
            fetchReply: true
        });

        let viewingCat = null;   // category currently shown (null = overview)
        let practice = null;     // practice state while practicing

        // Stays active while they're using it; closes after 15 minutes of no clicks
        const collector = reply.createMessageComponentCollector({ idle: 15 * 60 * 1000 });
        collector.on('collect', async i => {
            const id = i.customId;
            let embeds, components;

            if (id === 'help_category') {
                const key = i.values[0];
                const cat = cats.find(c => c.key === key);
                viewingCat = cat ? key : null;
                practice = null;
                embeds = [cat ? categoryEmbed(cat) : overviewEmbed(cats)];
                components = helpComponents(cats, viewingCat);
            } else if (id === 'help_practice' || id === 'help_again') {
                practice = newPractice(id === 'help_again' ? practice?.catKey ?? null : viewingCat);
                embeds = [practiceEmbed(practice, cats)];
                components = practiceComponents(practice);
            } else if (id === 'help_back') {
                practice = null;
                const cat = cats.find(c => c.key === viewingCat);
                embeds = [cat ? categoryEmbed(cat) : overviewEmbed(cats)];
                components = helpComponents(cats, viewingCat);
            } else if (practice && id.startsWith('help_ans_')) {
                answerPractice(practice, Number(id.replace('help_ans_', '')));
                embeds = [practiceEmbed(practice, cats)];
                components = practiceComponents(practice);
            } else if (practice && id === 'help_next') {
                nextPractice(practice);
                embeds = [practiceEmbed(practice, cats)];
                components = practiceComponents(practice);
            } else if (practice && id === 'help_skip') {
                skipPractice(practice);
                embeds = [practiceEmbed(practice, cats)];
                components = practiceComponents(practice);
            } else {
                return;
            }

            await i.update({ embeds, components }).catch(() => {});
        });
        collector.on('end', () => {
            interaction.editReply({ components: [] }).catch(() => {});
        });
    }
};
