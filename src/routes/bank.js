// Bank statements (Cash Flow → Société Générale). Administrators only: this is bank account data.
//
// GET  /bank/categories        -> { income: [...], expense: [...], uncategorised, aiAvailable }
// POST /bank/prepare           -> suggested category + duplicate flag for each parsed statement line
// POST /bank/import            -> save the confirmed lines (duplicates skipped) and remember the categories
// GET  /bank/movements?from&to -> saved movements (+ imported statements)
// PATCH  /bank/movements/:id    -> change the category (also remembered for the counterparty)
// DELETE /bank/movements/:id    -> delete one movement
// DELETE /bank/statements/:id   -> undo an import (deletes the statement and its movements)
const express = require('express');
const crypto = require('crypto');
const authentification = require('../middlewares/authentification');
const { requireAdmin } = require('../middlewares/authentification');
const { BankMovement, BankStatement, BankCategoryRule } = require('../models/bank');
const { CATEGORIES, UNCATEGORISED, isValidCategory, counterpartyKey, ruleCategory, aiCategories } = require('../services/bankCategories');
const { parseDay, BadRequest } = require('../services/query');
const router = new express.Router();

const MAX_LINES = 2000;

class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

const isoDay = (s) => (typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);
const normText = (s) => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toUpperCase().replace(/\s+/g, ' ').trim();

// Validate and clean the lines sent by the browser
function cleanLines(lines) {
    if (!Array.isArray(lines) || lines.length === 0) throw new HttpError(400, 'No statement lines received');
    if (lines.length > MAX_LINES) throw new HttpError(400, `Too many lines (max ${MAX_LINES})`);
    return lines.map((l, i) => {
        const date = isoDay(l.date);
        const amount = Math.round(Number(l.amount) * 100) / 100;
        if (!date || !['income', 'expense'].includes(l.direction) || !(amount > 0)) {
            throw new HttpError(400, `Invalid line ${i + 1}`);
        }
        return {
            date,
            valueDate: isoDay(l.valueDate) || date,
            direction: l.direction,
            amount,
            description: String(l.description || '').slice(0, 1000),
            counterparty: String(l.counterparty || '').slice(0, 200),
            category: typeof l.category === 'string' ? l.category : undefined,
            categorySource: typeof l.categorySource === 'string' ? l.categorySource : undefined,
        };
    });
}

// Same account + date + direction + amount + description = same movement. Identical lines on the same
// day within one statement get an occurrence number so they are not merged.
function withHashes(accountNumber, lines) {
    const seen = new Map();
    return lines.map((l) => {
        const base = [accountNumber || '', l.date, l.direction, Math.round(l.amount * 100), normText(l.description)].join('|');
        const n = (seen.get(base) || 0) + 1;
        seen.set(base, n);
        return { ...l, hash: crypto.createHash('sha1').update(`${base}|${n}`).digest('hex') };
    });
}

function sendError(res, e, what) {
    if (e instanceof HttpError) return res.status(e.status).send({ message: e.message });
    console.error(`Error ${what}:`, e);
    res.status(500).send({ message: `Failed ${what}` });
}

router.get('/bank/categories', authentification, requireAdmin, (req, res) => {
    res.status(200).send({ ...CATEGORIES, uncategorised: UNCATEGORISED, aiAvailable: !!process.env.OPENAI_API_KEY });
});

router.post('/bank/prepare', authentification, requireAdmin, async (req, res) => {
    try {
        const accountNumber = String(req.body.accountNumber || '');
        const lines = withHashes(accountNumber, cleanLines(req.body.lines));

        const [existing, rules] = await Promise.all([
            BankMovement.find({ hash: { $in: lines.map((l) => l.hash) } }, { hash: 1 }).lean(),
            BankCategoryRule.find({ key: { $in: [...new Set(lines.map((l) => counterpartyKey(l.counterparty)))] } }).lean(),
        ]);
        const existingHashes = new Set(existing.map((e) => e.hash));
        const remembered = new Map(rules.map((r) => [`${r.key}|${r.direction}`, r.category]));

        const result = lines.map((l) => {
            const memory = remembered.get(`${counterpartyKey(l.counterparty)}|${l.direction}`);
            if (memory && isValidCategory(l.direction, memory)) return { category: memory, source: 'memory', reason: 'Your previous choice' };
            const rule = ruleCategory(l);
            if (rule) return { category: rule, source: 'rule', reason: 'Built-in rule' };
            return { category: UNCATEGORISED, source: 'none', reason: '' };
        });

        // AI for the rest: one request, one entry per unique counterparty + direction
        const unknown = new Map();
        result.forEach((r, i) => {
            if (r.source !== 'none') return;
            const k = `${counterpartyKey(lines[i].counterparty) || normText(lines[i].description).slice(0, 40)}|${lines[i].direction}`;
            if (!unknown.has(k)) unknown.set(k, { line: lines[i], indexes: [] });
            unknown.get(k).indexes.push(i);
        });
        const groups = [...unknown.values()];
        const ai = await aiCategories(groups.map((g) => g.line));
        groups.forEach((g, gi) => {
            const suggestion = ai.get(gi);
            if (!suggestion) return;
            g.indexes.forEach((i) => { result[i] = { category: suggestion.category, source: 'ai', reason: suggestion.reason }; });
        });

        res.status(200).send({
            lines: result.map((r, i) => ({ ...r, duplicate: existingHashes.has(lines[i].hash) })),
            aiAvailable: !!process.env.OPENAI_API_KEY,
            aiUsed: groups.length > 0 && !!process.env.OPENAI_API_KEY,
        });
    } catch (e) {
        sendError(res, e, 'preparing statement');
    }
});

router.post('/bank/import', authentification, requireAdmin, async (req, res) => {
    try {
        const meta = req.body.statement || {};
        const accountNumber = String(meta.accountNumber || '');
        const lines = withHashes(accountNumber, cleanLines(req.body.lines));
        for (const l of lines) {
            if (!l.category || !isValidCategory(l.direction, l.category)) l.category = UNCATEGORISED;
            if (!['rule', 'memory', 'ai', 'user', 'none'].includes(l.categorySource)) l.categorySource = 'user';
        }

        const existing = new Set((await BankMovement.find({ hash: { $in: lines.map((l) => l.hash) } }, { hash: 1 }).lean()).map((e) => e.hash));
        const toInsert = lines.filter((l) => !existing.has(l.hash));
        if (toInsert.length === 0) {
            return res.status(200).send({ inserted: 0, skipped: lines.length, statement: null });
        }

        const statement = await BankStatement.create({
            bank: String(meta.bank || 'Société Générale'),
            accountNumber,
            periodStart: isoDay(meta.periodStart) ? new Date(`${meta.periodStart}T00:00:00Z`) : undefined,
            periodEnd: isoDay(meta.periodEnd) ? new Date(`${meta.periodEnd}T00:00:00Z`) : undefined,
            openingBalance: Number.isFinite(Number(meta.openingBalance)) ? Number(meta.openingBalance) : undefined,
            closingBalance: Number.isFinite(Number(meta.closingBalance)) ? Number(meta.closingBalance) : undefined,
            totalDebit: Number.isFinite(Number(meta.totalDebit)) ? Number(meta.totalDebit) : undefined,
            totalCredit: Number.isFinite(Number(meta.totalCredit)) ? Number(meta.totalCredit) : undefined,
            fileName: String(meta.fileName || '').slice(0, 200),
            linesInStatement: Number(meta.linesInStatement) || lines.length,
            linesImported: toInsert.length,
            importedBy: String(req.user._id),
        });

        if (toInsert.length) {
            await BankMovement.insertMany(toInsert.map((l) => ({
                bank: statement.bank,
                accountNumber,
                date: new Date(`${l.date}T00:00:00Z`),
                valueDate: new Date(`${l.valueDate}T00:00:00Z`),
                description: l.description,
                counterparty: l.counterparty,
                direction: l.direction,
                amount: l.amount,
                category: l.category,
                categorySource: l.categorySource,
                statement: statement._id,
                hash: l.hash,
                createdBy: String(req.user._id),
            })), { ordered: false });
        }

        // Remember the confirmed category of every counterparty for the next statements
        const memory = new Map();
        for (const l of lines) {
            const key = counterpartyKey(l.counterparty);
            if (key && l.category !== UNCATEGORISED) memory.set(`${key}|${l.direction}`, { key, direction: l.direction, category: l.category, counterparty: l.counterparty });
        }
        if (memory.size) {
            await BankCategoryRule.bulkWrite([...memory.values()].map((m) => ({
                updateOne: {
                    filter: { key: m.key, direction: m.direction },
                    update: { $set: { category: m.category, counterparty: m.counterparty, updatedBy: String(req.user._id) } },
                    upsert: true,
                },
            })));
        }

        res.status(201).send({ inserted: toInsert.length, skipped: lines.length - toInsert.length, statement: statement._id });
    } catch (e) {
        sendError(res, e, 'importing statement');
    }
});

router.get('/bank/movements', authentification, requireAdmin, async (req, res) => {
    try {
        const filter = {};
        const from = parseDay(req.query.from, false);
        const to = parseDay(req.query.to, true);
        if (from || to) {
            filter.date = {};
            if (from) filter.date.$gte = from;
            if (to) filter.date.$lte = to;
        }
        const [movements, statements] = await Promise.all([
            BankMovement.find(filter, { hash: 0 }).sort({ date: 1, _id: 1 }).lean(),
            BankStatement.find({}).sort({ periodStart: 1 }).lean(),
        ]);
        res.status(200).send({ movements, statements });
    } catch (e) {
        if (e instanceof BadRequest) return res.status(400).send({ message: e.message });
        sendError(res, e, 'loading movements');
    }
});

const isObjectId = (v) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);

router.patch('/bank/movements/:id', authentification, requireAdmin, async (req, res) => {
    try {
        if (!isObjectId(req.params.id)) throw new HttpError(400, 'Invalid id');
        const movement = await BankMovement.findById(req.params.id);
        if (!movement) throw new HttpError(404, 'Movement not found');
        const category = String(req.body.category || '');
        if (!isValidCategory(movement.direction, category)) throw new HttpError(400, 'Invalid category');
        movement.category = category;
        movement.categorySource = 'user';
        await movement.save();
        const key = counterpartyKey(movement.counterparty);
        if (key && category !== UNCATEGORISED) {
            await BankCategoryRule.updateOne(
                { key, direction: movement.direction },
                { $set: { category, counterparty: movement.counterparty, updatedBy: String(req.user._id) } },
                { upsert: true }
            );
        }
        const out = movement.toObject();
        delete out.hash;
        res.status(200).send({ movement: out });
    } catch (e) {
        sendError(res, e, 'updating movement');
    }
});

router.delete('/bank/movements/:id', authentification, requireAdmin, async (req, res) => {
    try {
        if (!isObjectId(req.params.id)) throw new HttpError(400, 'Invalid id');
        const deleted = await BankMovement.findByIdAndDelete(req.params.id);
        if (!deleted) throw new HttpError(404, 'Movement not found');
        res.status(200).send({ deleted: req.params.id });
    } catch (e) {
        sendError(res, e, 'deleting movement');
    }
});

router.delete('/bank/statements/:id', authentification, requireAdmin, async (req, res) => {
    try {
        if (!isObjectId(req.params.id)) throw new HttpError(400, 'Invalid id');
        const statement = await BankStatement.findByIdAndDelete(req.params.id);
        if (!statement) throw new HttpError(404, 'Statement not found');
        const { deletedCount } = await BankMovement.deleteMany({ statement: statement._id });
        res.status(200).send({ deleted: req.params.id, movementsDeleted: deletedCount });
    } catch (e) {
        sendError(res, e, 'deleting statement');
    }
});

module.exports = router;
