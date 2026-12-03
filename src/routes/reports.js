// Report totals computed in MongoDB, so the frontend no longer downloads every transaction.
//
// GET /reports/aggregate?from=YYYY-MM-DD&to=YYYY-MM-DD&by=center|worker|service&period=month|day
//                       &center=id1,id2&worker=id1,id2&bank=1
//
// Response: { rows: [{ center|worker|service?, period?, type: "revenue"|"cost", amount, count }] }
//   - amount is EXCLUDING taxes: cost / (1 + taxes/100)   (taxes is a percentage)
//   - costs = transactions with typeOfTransaction "cost" + every cost transaction
//   - periods are UTC: "2026-03" (month) or "2026-03-05" (day)
//   - regular users only get totals for their own records (same rule as the lists)
//   - bank=1 (administrators, used by Cash Flow): Société Générale expenses are added as costs of the BOSQUET
//     center (the account belongs to the cabinet at 40 Avenue Bosquet), with their category as "service".
//     Bank amounts are what the bank debited (no VAT breakdown on statements).
const express = require('express');
const Transaction = require('../models/transaction');
const CostTransaction = require('../models/costTransaction');
const Center = require('../models/center');
const { BankMovement } = require('../models/bank');
const authentification = require('../middlewares/authentification');
const { BadRequest, buildTransactionFilter, parseDay } = require('../services/query');
const router = new express.Router();

const GROUP_FIELDS = ['center', 'worker', 'service'];
const PERIOD_FORMATS = { month: '%Y-%m', day: '%Y-%m-%d' };

// cost / (1 + taxes/100), falling back to cost when taxes is missing or nonsensical
const NET_AMOUNT = {
    $let: {
        vars: {
            cost: { $ifNull: ['$cost', 0] },
            taxes: { $ifNull: ['$taxes', 0] }
        },
        in: {
            $cond: [
                { $gt: ['$$taxes', -100] },
                { $divide: ['$$cost', { $add: [1, { $divide: ['$$taxes', 100] }] }] },
                '$$cost'
            ]
        }
    }
};

// Société Générale expenses as BOSQUET costs (only when asked for, for admins, and when the filters allow it)
async function bankUnion(req) {
    if (req.query.bank !== '1' || !req.user || req.user.isAdmin !== true) return [];
    if (req.query.worker || req.query.client || req.query.service) return []; // bank movements have none of these
    const bosquet = await Center.findOne({ name: /^\s*BOSQUET\s*$/i }, { _id: 1 }).lean();
    if (!bosquet) return [];
    const bosquetId = String(bosquet._id);
    if (req.query.center && !String(req.query.center).split(',').map((c) => c.trim()).includes(bosquetId)) return [];
    const date = {};
    const from = parseDay(req.query.from, false);
    const to = parseDay(req.query.to, true);
    if (from) date.$gte = from;
    if (to) date.$lte = to;
    return [{
        $unionWith: {
            coll: BankMovement.collection.name,
            pipeline: [
                { $match: { direction: 'expense', ...(from || to ? { date } : {}) } },
                { $project: { center: { $literal: bosquetId }, worker: { $literal: null }, service: '$category', date: 1, type: { $literal: 'cost' }, amount: '$amount' } },
            ],
        },
    }];
}

router.get('/reports/aggregate', authentification, async (req, res) => {
    try {
        const { by, period } = req.query;
        if (by !== undefined && !GROUP_FIELDS.includes(by)) throw new BadRequest(`"by" must be one of ${GROUP_FIELDS.join(', ')}`);
        if (period !== undefined && !PERIOD_FORMATS[period]) throw new BadRequest('"period" must be "month" or "day"');

        const match = buildTransactionFilter(req);
        const project = (typeExpr) => ({ $project: { center: 1, worker: 1, service: 1, date: 1, type: typeExpr, amount: NET_AMOUNT } });

        const pipeline = [
            { $match: match },
            project({
                $switch: {
                    branches: [
                        { case: { $eq: ['$typeOfTransaction', 'revenue'] }, then: 'revenue' },
                        { case: { $eq: ['$typeOfTransaction', 'cost'] }, then: 'cost' }
                    ],
                    default: null
                }
            }),
            {
                $unionWith: {
                    coll: CostTransaction.collection.name,
                    pipeline: [{ $match: match }, project({ $literal: 'cost' })]
                }
            },
            ...(await bankUnion(req)),
            { $match: { type: { $ne: null } } },
            {
                $group: {
                    _id: {
                        group: by ? `$${by}` : null,
                        period: period ? { $dateToString: { format: PERIOD_FORMATS[period], date: '$date', timezone: 'UTC' } } : null,
                        type: '$type'
                    },
                    amount: { $sum: '$amount' },
                    count: { $sum: 1 }
                }
            },
            { $sort: { '_id.period': 1, '_id.group': 1 } }
        ];

        const groups = await Transaction.aggregate(pipeline);

        const rows = groups.map(g => ({
            ...(by ? { [by]: g._id.group } : {}),
            ...(period ? { period: g._id.period } : {}),
            type: g._id.type,
            amount: Math.round(g.amount * 100) / 100,
            count: g.count
        }));

        res.status(200).send({ rows });
    } catch (e) {
        if (e instanceof BadRequest) return res.status(400).send({ message: e.message });
        console.error('Error aggregating report:', e);
        res.status(500).send({ message: 'Failed to compute report' });
    }
});

// GET /reports/top-clients?from=YYYY-MM-DD&to=YYYY-MM-DD&limit=10
//
// Clients (patients) who spent the most: revenue transactions with typeOfClient "client",
// grouped by client, amounts INCLUDING taxes (the price the client paid).
// No from/to = all time. Same ownership rule as the lists (regular users: their own records).
// Response: { clients: [{ client: id, total, count }] }, highest total first.
router.get('/reports/top-clients', authentification, async (req, res) => {
    try {
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));
        const match = {
            ...buildTransactionFilter(req),
            typeOfTransaction: 'revenue',
            typeOfClient: 'client',
            client: { $nin: [null, ''] }
        };

        const groups = await Transaction.aggregate([
            { $match: match },
            { $group: { _id: '$client', total: { $sum: { $ifNull: ['$cost', 0] } }, count: { $sum: 1 } } },
            { $sort: { total: -1, _id: 1 } },
            { $limit: limit }
        ]);

        const clients = groups.map(g => ({
            client: g._id,
            total: Math.round(g.total * 100) / 100,
            count: g.count
        }));

        res.status(200).send({ clients });
    } catch (e) {
        if (e instanceof BadRequest) return res.status(400).send({ message: e.message });
        console.error('Error computing top clients:', e);
        res.status(500).send({ message: 'Failed to compute top clients' });
    }
});

module.exports = router;
