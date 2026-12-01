const {
    SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, StringSelectMenuBuilder
} = require('discord.js');

// ── Which category each command shows under in /help ──
// Commands not listed here still appear automatically under "Other".
const CATEGORIES = [
    { key: 'alliances', name: '🤝 Alliances', commands: ['alliance-add', 'alliance-edit', 'alliance-list', 'alliance-list-post', 'alliance-stats', 'alliance-history', 'alliance-notes', 'migrate-to-teams', 'sendteamlinks'] },
    { key: 'reps', name: '👥 Reps', commands: ['rep-lookup', 'rep-request', 'rep-swap', 'rep-retire', 'role-sync'] },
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
            `or use \`/help command:<name>\` to look up a single command.`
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

        // ── Overview + category picker ──
        const reply = await interaction.reply({
            embeds: [overviewEmbed(cats)],
            components: [categoryMenu(cats)],
            ephemeral: true,
            fetchReply: true
        });

        // Let them flip between categories for 10 minutes
        const collector = reply.createMessageComponentCollector({ time: 10 * 60 * 1000 });
        collector.on('collect', async i => {
            if (i.customId !== 'help_category') return;
            const key = i.values[0];
            const cat = cats.find(c => c.key === key);
            await i.update({
                embeds: [cat ? categoryEmbed(cat) : overviewEmbed(cats)],
                components: [categoryMenu(cats, cat ? key : null)]
            }).catch(() => {});
        });
        collector.on('end', () => {
            interaction.editReply({ components: [] }).catch(() => {});
        });
    }
};
