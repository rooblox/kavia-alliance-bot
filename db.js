const mongoose = require('mongoose');

async function connectDB() {
    try {
        await mongoose.connect(process.env.MONGODB_URI, {
            dbName: 'alliance-bot'
        });
        console.log('✅ Connected to MongoDB (alliance-bot)');
    } catch (err) {
        console.error('❌ MongoDB connection error:', err);
        process.exit(1);
    }
}

const allianceSchema = new mongoose.Schema({
    groupName: { type: String, required: true, unique: true },
    ourReps: { type: String, default: 'N/A' },
    theirReps: { type: String, default: 'N/A' },
    discordLink: { type: String, default: 'N/A' },
    robloxLink: { type: String, default: 'N/A' },
    allianceServerLink: { type: String, default: 'N/A' },
    repRoleId: { type: String, default: null },
    ourRepRoleId: { type: String, default: null },
    welcomeChannelId: { type: String, default: null },
    section: { type: String, enum: ['Restaurants', 'Cafes', 'Others'], required: false, default: null },
    team: { type: Number, min: 1, max: 5, default: null },
    theirRepIds: [{ type: String }],
    ourRepIds: [{ type: String }],
    strikes: [
        {
            number: Number,
            reason: String,
            notes: String,
            addedBy: String,
            addedOn: String,
            removed: { type: Boolean, default: false },
            removedBy: String,
            removalReason: String,
            removedOn: String
        }
    ],
    notes: [
        {
            number: Number,
            text: String,
            addedBy: String,
            addedAt: String,
            followupDays: { type: Number, default: 0 },
            removed: { type: Boolean, default: false },
            removedBy: String,
            removedAt: String
        }
    ],
    warnings: [
        {
            number: Number,
            reason: String,
            addedBy: String,
            addedOn: String
        }
    ],
    addedBy: { type: String, default: null }, // Discord ID of whoever ran /alliance-add (alliance quota)
    addedAt: { type: Date, default: Date.now }
});

const allianceListMessageSchema = new mongoose.Schema({
    messageId: { type: String, required: true },
    channelId: { type: String, required: true }
});

const disciplinePendingSchema = new mongoose.Schema({
    groupName: { type: String, required: true, unique: true },
    pendingKicks: [{ type: String }],
    acknowledgedKicks: [{ type: String }],
    allianceData: { type: Object },
    actionLabel: { type: String },
    actionColor: { type: mongoose.Schema.Types.Mixed },
    reason: { type: String },
    rank: { type: String },
    staffName: { type: String },
    guildId: { type: String },
    isStrike: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now }
});

const strikePendingSchema = new mongoose.Schema({
    key: { type: String, required: true, unique: true },
    acknowledged: [{ type: String }],
    createdAt: { type: Date, default: Date.now }
});

const qotdScheduleSchema = new mongoose.Schema({
    weekStart: { type: String, required: true, unique: true },
    messageId: { type: String, default: null },
    days: { type: Object, default: {} },
    createdAt: { type: Date, default: Date.now }
});

const awarenessScheduleSchema = new mongoose.Schema({
    monthKey: { type: String, required: true, unique: true },
    messageId: { type: String, default: null },
    entries: { type: Array, default: [] },
    createdAt: { type: Date, default: Date.now }
});

const blacklistedUserSchema = new mongoose.Schema({
    discordId: { type: String, required: true },
    discordTag: { type: String, default: 'Unknown' },
    robloxUsername: { type: String, default: null },
    allianceName: { type: String, required: true },
    reason: { type: String, required: true },
    addedBy: { type: String, required: true },
    addedAt: { type: Date, default: Date.now }
});

// Persists active /checkin sessions across bot restarts.
const checkinSessionSchema = new mongoose.Schema({
    channelId:        { type: String, required: true, unique: true },
    groupName:        { type: String, required: true },
    responded:        { type: Boolean, default: false },
    confirmed:        { type: Boolean, default: false },
    noResponse:       { type: Boolean, default: false },
    reminder24Sent:   { type: Boolean, default: false },
    messageId:        { type: String, default: null },
    startedAt:        { type: Number, required: true },
    trackingMessageId:{ type: String, default: null },
    createdAt:        { type: Date, default: Date.now }
});

// Persists active /topost sessions across bot restarts.
const topostSessionSchema = new mongoose.Schema({
    key: { type: String, required: true, unique: true },
    groupName: { type: String, required: true },
    channelId: { type: String, required: true },
    userId: { type: String, required: true },
    responded: { type: Boolean, default: false },
    confirmed: { type: Boolean, default: false },
    noResponse: { type: Boolean, default: false },
    reminder24Sent: { type: Boolean, default: false },
    startedAt: { type: Number, required: true },
    trackingMessageId: { type: String, default: null },
    createdAt: { type: Date, default: Date.now }
});

// Tracks who has been sent a training invite DM — so we never ask again
const trainingInviteSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    sentAt: { type: Date, default: Date.now },
    response: { type: String, enum: ['yes', 'no', 'pending'], default: 'pending' },
    respondedAt: { type: Date, default: null }
});

// Persistent reminder state — survives bot restarts
// key examples: 'verify_reminder_{userId}', 'missing_rep_{groupName}'
const reminderStateSchema = new mongoose.Schema({
    key: { type: String, required: true, unique: true },
    lastSentAt: { type: Date, required: true }
});

// Blacklisted Roblox groups — users in these groups are kicked during verification
// and monitored weekly
const robloxGroupBlacklistSchema = new mongoose.Schema({
    groupId:      { type: Number, required: true, unique: true },
    groupName:    { type: String, default: 'Unknown' },
    reason:       { type: String, required: true },
    addedBy:      { type: String, required: true },
    addedAt:      { type: Date,   default: Date.now },
    expiresAt:    { type: Date,   default: null },
    watchedUsers: [{ type: String }]
});

// The current /pay-calculate session — kept in MongoDB so a bot restart doesn't wipe it
const paySessionSchema = new mongoose.Schema({
    key:       { type: String, required: true, unique: true }, // always 'current'
    initiator: { type: String, default: null },
    records:   { type: Object, default: {} },  // userId → pay record
    pending:   { type: Object, default: {} },  // userId → { reviewChannelId, reviewMessageId } (Roblox username requests)
    updatedAt: { type: Date, default: Date.now }
}, { minimize: false });

// Staff Roblox usernames remembered between pay months (entered once, reused every month)
const staffRobloxUsernameSchema = new mongoose.Schema({
    userId:         { type: String, required: true, unique: true },
    robloxUsername: { type: String, required: true },
    robloxUserId:   { type: Number, default: null },
    updatedAt:      { type: Date, default: Date.now }
});

// Pay follow-ups that must survive restarts:
//   kind 'group_wait' — member hasn't been in the Roblox group 14 days; remind the requester at dueAt
//   kind 'username'   — Roblox username re-requested; DM the requester when the member answers
const payFollowUpSchema = new mongoose.Schema({
    kind:        { type: String, enum: ['group_wait', 'username'], required: true },
    memberId:    { type: String, required: true },
    requesterId: { type: String, required: true },
    amount:      { type: Number, default: null },
    dueAt:       { type: Date, default: null },
    done:        { type: Boolean, default: false },
    createdAt:   { type: Date, default: Date.now }
});

// Weekly stats report numbers — saved so restarts don't reset them to 0
const weeklyStatsSchema = new mongoose.Schema({
    key:          { type: String, required: true, unique: true }, // always 'stats'
    current:      { type: mongoose.Schema.Types.Mixed, default: {} },
    last:         { type: mongoose.Schema.Types.Mixed, default: {} },
    lastReportAt: { type: Date, default: null }
}, { minimize: false });

// Rep requests from the #request-a-rep panel (or /rep-request manual)
const repRequestSchema = new mongoose.Schema({
    type:            { type: String, enum: ['new', 'replace', 'team'], required: true },
    status:          { type: String, enum: ['open', 'partial', 'assigned', 'declined', 'moved'], default: 'open' },
    movedTo:         { type: Number, default: null },  // team change requests
    requesterId:     { type: String, required: true },
    groupName:       { type: String, required: true },
    registered:      { type: Boolean, default: false },   // alliance exists in the bot
    requesterIsRep:  { type: Boolean, default: true },    // false = picked the alliance from the full list (not a listed rep)
    discordLink:     { type: String, default: 'N/A' },
    robloxLink:      { type: String, default: 'N/A' },
    allianceLink:    { type: String, default: 'N/A' },
    count:           { type: Number, default: 1 },
    reason:          { type: String, default: null },
    assigned:        [{ type: String }],
    replaced:        [{ type: String }],
    qa:              [{ askedBy: String, question: String, answer: String, askedAt: Date, answeredAt: Date }],
    joins:           [{ repId: String, joinedAt: Date, status: String, respondedBy: String, respondedAt: Date }], // new rep says "I've joined" → alliance confirms
    declinedBy:      { type: String, default: null },
    declineReason:   { type: String, default: null },
    staffChannelId:  { type: String, default: null },
    staffMessageId:  { type: String, default: null },
    allianceChannelId: { type: String, default: null }, // live status card in the alliance's own channel
    allianceMessageId: { type: String, default: null },
    createdAt:       { type: Date, default: Date.now }
});

// Small key/value settings the bot remembers (e.g. the IDs of roles it created)
const botConfigSchema = new mongoose.Schema({
    key:   { type: String, required: true, unique: true },
    value: { type: mongoose.Schema.Types.Mixed, default: null }
}, { minimize: false });

// A rep left the alliance hub — the alert messages + their button state (survives restarts)
const repLeftAlertSchema = new mongoose.Schema({
    userId:       { type: String, required: true, index: true },
    userTag:      { type: String, default: '' },
    allianceName: { type: String, required: true },
    isTheirRep:   { type: Boolean, default: true },
    embed:        { type: mongoose.Schema.Types.Mixed, default: null },   // base embed, rebuilt with status lines
    messages:     [{ channelId: String, messageId: String }],
    awareBy:      { type: String, default: null },
    awareAt:      { type: Date, default: null },
    removedBy:    { type: String, default: null },
    removedAt:    { type: Date, default: null },
    remindBy:     { type: String, default: null },
    remindAt:     { type: Date, default: null },
    remindChannelId: { type: String, default: null },
    reminded:     { type: Boolean, default: false },
    rejoinedAt:   { type: Date, default: null },
    createdAt:    { type: Date, default: Date.now }
});

// Website dashboard usage — one row per person (their card in the usage channel)
const dashboardUserSchema = new mongoose.Schema({
    userId:    { type: String, required: true, unique: true },
    kind:      { type: String, default: 'staff' },   // 'leadership' | 'staff' | 'rep'
    visits:    { type: Number, default: 0 },
    firstAt:   { type: Date, default: Date.now },
    lastAt:    { type: Date, default: Date.now },
    messageId: { type: String, default: null }
});

const Alliance            = mongoose.models.Alliance         || mongoose.model('Alliance', allianceSchema);
const AllianceListMessage = mongoose.models.AllianceListMessage || mongoose.model('AllianceListMessage', allianceListMessageSchema);
const DisciplinePending   = mongoose.models.DisciplinePending   || mongoose.model('DisciplinePending', disciplinePendingSchema);
const StrikePending       = mongoose.models.StrikePending       || mongoose.model('StrikePending', strikePendingSchema);
const QotdSchedule        = mongoose.models.QotdSchedule        || mongoose.model('QotdSchedule', qotdScheduleSchema);
const AwarenessSchedule   = mongoose.models.AwarenessSchedule   || mongoose.model('AwarenessSchedule', awarenessScheduleSchema);
const BlacklistedUser     = mongoose.models.BlacklistedUser     || mongoose.model('BlacklistedUser', blacklistedUserSchema);
const CheckinSession      = mongoose.models.CheckinSession      || mongoose.model('CheckinSession', checkinSessionSchema);
const TopostSession       = mongoose.models.TopostSession       || mongoose.model('TopostSession', topostSessionSchema);
const TrainingInvite      = mongoose.models.TrainingInvite      || mongoose.model('TrainingInvite', trainingInviteSchema);
const ReminderState          = mongoose.models.ReminderState          || mongoose.model('ReminderState', reminderStateSchema);
const RobloxGroupBlacklist   = mongoose.models.RobloxGroupBlacklist   || mongoose.model('RobloxGroupBlacklist', robloxGroupBlacklistSchema);
const PaySession             = mongoose.models.PaySession             || mongoose.model('PaySession', paySessionSchema);
const StaffRobloxUsername    = mongoose.models.StaffRobloxUsername    || mongoose.model('StaffRobloxUsername', staffRobloxUsernameSchema);
const PayFollowUp            = mongoose.models.PayFollowUp            || mongoose.model('PayFollowUp', payFollowUpSchema);
const WeeklyStats            = mongoose.models.WeeklyStats            || mongoose.model('WeeklyStats', weeklyStatsSchema);
const RepRequest             = mongoose.models.RepRequest             || mongoose.model('RepRequest', repRequestSchema);
const BotConfig              = mongoose.models.BotConfig              || mongoose.model('BotConfig', botConfigSchema);
const DashboardUser          = mongoose.models.DashboardUser          || mongoose.model('DashboardUser', dashboardUserSchema);
const RepLeftAlert           = mongoose.models.RepLeftAlert           || mongoose.model('RepLeftAlert', repLeftAlertSchema);

module.exports = {
    connectDB,
    Alliance,
    AllianceListMessage,
    DisciplinePending,
    StrikePending,
    QotdSchedule,
    AwarenessSchedule,
    BlacklistedUser,
    CheckinSession,
    TopostSession,
    TrainingInvite,
    ReminderState,
    RobloxGroupBlacklist,
    PaySession,
    StaffRobloxUsername,
    PayFollowUp,
    WeeklyStats,
    RepRequest,
    BotConfig,
    RepLeftAlert,
    DashboardUser
};