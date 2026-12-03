const mongoose = require('mongoose');

// Bank account movements imported from statements (Société Générale). Kept separate from GoGain's
// revenue/cost transactions: card settlements (REMISE CB) are patient payments already recorded as
// revenue, so mixing them would count the same money twice. They only feed Cash Flow → Société Générale.
const bankMovementSchema = new mongoose.Schema({
    bank: { type: String, required: true, default: 'Société Générale' },
    accountNumber: { type: String, default: '' },
    date: { type: Date, required: true },          // operation date (UTC midnight)
    valueDate: { type: Date },
    description: { type: String, default: '' },
    counterparty: { type: String, default: '' },
    direction: { type: String, enum: ['income', 'expense'], required: true },
    amount: { type: Number, required: true, min: 0 },
    category: { type: String, default: 'Uncategorised' },
    categorySource: { type: String, enum: ['rule', 'memory', 'ai', 'user', 'none', 'migrated'], default: 'none' },
    statement: { type: mongoose.Schema.Types.ObjectId, ref: 'BankStatement' },
    hash: { type: String, required: true, unique: true },   // duplicate protection
    createdBy: { type: String, default: '' },
}, { collection: 'bankmovements', timestamps: true });
bankMovementSchema.index({ date: 1 });
bankMovementSchema.index({ accountNumber: 1, date: 1 });

// One document per imported statement (period, balances, totals)
const bankStatementSchema = new mongoose.Schema({
    bank: { type: String, default: 'Société Générale' },
    accountNumber: { type: String, default: '' },
    periodStart: { type: Date },
    periodEnd: { type: Date },
    openingBalance: { type: Number },
    closingBalance: { type: Number },
    totalDebit: { type: Number },
    totalCredit: { type: Number },
    fileName: { type: String, default: '' },
    linesInStatement: { type: Number, default: 0 },
    linesImported: { type: Number, default: 0 },
    importedBy: { type: String, default: '' },
}, { collection: 'bankstatements', timestamps: true });

// Remembered category per counterparty and direction (learned from confirmed imports)
const bankCategoryRuleSchema = new mongoose.Schema({
    key: { type: String, required: true },          // normalised counterparty
    direction: { type: String, enum: ['income', 'expense'], required: true },
    category: { type: String, required: true },
    counterparty: { type: String, default: '' },    // display name
    updatedBy: { type: String, default: '' },
}, { collection: 'bankcategoryrules', timestamps: true });
bankCategoryRuleSchema.index({ key: 1, direction: 1 }, { unique: true });

module.exports = {
    BankMovement: mongoose.model('BankMovement', bankMovementSchema),
    BankStatement: mongoose.model('BankStatement', bankStatementSchema),
    BankCategoryRule: mongoose.model('BankCategoryRule', bankCategoryRuleSchema),
};
