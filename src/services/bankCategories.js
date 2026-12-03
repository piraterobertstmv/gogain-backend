// Categories for bank movements and how they are suggested:
// 1) remembered choice for the counterparty (BankCategoryRule), 2) built-in rules, 3) AI (OpenAI), else "Uncategorised".

const UNCATEGORISED = 'Uncategorised';

const CATEGORIES = {
    income: [
        'Card payments',
        'Health insurance',
        'Patient transfers',
        'Cheques',
        'Rent received',
        'Coaching & services',
        'Grants & aid',
        'Refunds',
        'Other income',
    ],
    expense: [
        // GoGain cost types
        'ASSURANCE', 'CHARGES SOCIALES', 'CREDIT CABINET', 'FRAIS BANQUE', 'GYM', 'INTERNET', 'LEASING MOTO',
        'LEASING VOITURE', 'LOGICIEL CABINET', 'LOYER CABINET', 'MASSE SALARIALE', 'MATERIEL CABINET', 'MUTUELLE',
        'MUTUELLE SALARIÉ', 'PREVOYANCE', 'TPE BANQUE', 'URSSAF/CHARGES SOCIALES',
        // Bank-statement extras
        'Taxes', 'Pension', 'Contractors', "Owner's pay", 'Travel', 'Meals', 'Personal expenses', 'Other expenses',
    ],
};

const isValidCategory = (direction, category) => category === UNCATEGORISED || (CATEGORIES[direction] || []).includes(category);

// "MACSF-ASSU-" / "Macsf assu" -> "macsf assu"
function counterpartyKey(counterparty) {
    return String(counterparty || '')
        .normalize('NFD').replace(/\p{M}/gu, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\b(m|mme|mlle|monsieur|madame|mr|ou)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// Built-in rules: [direction, regex on "counterparty | description", category]
const RULES = [
    ['income', /REMISE CB/i, 'Card payments'],
    ['income', /CPAM|AMELI|MUTUELLE|HARMONIE|MGEN|SAMCI|ALAN\b|SWISSLIFE|MALAKOFF/i, 'Health insurance'],
    ['income', /REMISE CHEQUE/i, 'Cheques'],
    ['income', /\bREMBT\b|REGULARISATION DE COMMISSION/i, 'Refunds'],
    ['income', /LOYER/i, 'Rent received'],
    ['income', /AGENCE DE SERVICES ET DE PAIEMENT|AIDE UNIQUE|DRFIP|SUBVENTION|BPI/i, 'Grants & aid'],
    ['income', /RETRO|COACHING/i, 'Coaching & services'],
    ['expense', /URSSAF/i, 'URSSAF/CHARGES SOCIALES'],
    ['expense', /SERVICE IMPOTS|IMPOTS|DGFIP|SAISIE ADMINISTRATIVE|\bSATD\b/i, 'Taxes'],
    ['expense', /CARPIMKO|C\.A\.R\.P\.I\.M\.K\.O|AG2R|RETRAITE/i, 'Pension'],
    ['expense', /PREVOYANCE|GIEPS|AGIPI|\bADIS\b/i, 'PREVOYANCE'],
    ['expense', /MACSF|AXA|ALLIANZ|KARAPASS|ASSURANCE/i, 'ASSURANCE'],
    ['expense', /MUTUELLE/i, 'MUTUELLE'],
    ['expense', /DOCTOLIB|EPSILOG|LOGICIEL|MICROSOFT|GOOGLE|ADOBE/i, 'LOGICIEL CABINET'],
    ['expense', /FREE PRO|FREEPRO|ORANGE|SFR|BOUYGUES/i, 'INTERNET'],
    ['expense', /ABONNEMENT MATERIEL|LOYER TPE|PINPAD/i, 'TPE BANQUE'],
    ['expense', /LOYER .*BOSQUET|GG IMMOBILIER/i, 'LOYER CABINET'],
    ['expense', /ECHEANCE PRET/i, 'CREDIT CABINET'],
    ['expense', /DIAC/i, 'LEASING VOITURE'],
    ['expense', /SOFINCO/i, 'LEASING MOTO'],
    ['expense', /^Soci[ée]t[ée] G[ée]n[ée]rale \(bank\)|FRAIS |CIONS |INT DEBITEURS|COTIS JAZZ/i, 'FRAIS BANQUE'],
    ['expense', /RITM|GYM|FITNESS|BASIC FIT/i, 'GYM'],
    ['expense', /GOVOYAGES|TAXI|UBER|SNCF|TRANSAVIA|AIR FRANCE|BOLT|G7/i, 'Travel'],
    ['expense', /RESTAURANT|CAFE|BOSQUET$|COOK D ASIE|BRASSERIE|BOULANGERIE|SUSHI/i, 'Meals'],
    ['expense', /CARREFOUR|FRANPRIX|MONOPRIX|HYPER|AMAZON|NOODORI|ONLINESTORE/i, 'Personal expenses'],
    ['expense', /GOENAGA/i, "Owner's pay"],
    ['expense', /MENAGE|PUBLICITE|FACTURE/i, 'Contractors'],
];

function ruleCategory(line) {
    const text = `${line.counterparty || ''} | ${line.description || ''}`;
    for (const [direction, re, category] of RULES) {
        if (direction === line.direction && re.test(text)) return category;
    }
    return null;
}

// Ask OpenAI for the lines nothing else could categorise. One request for all unique counterparties.
async function aiCategories(lines) {
    if (!process.env.OPENAI_API_KEY || lines.length === 0) return new Map();
    const items = lines.map((l, i) => ({
        i,
        direction: l.direction,
        counterparty: l.counterparty,
        description: String(l.description || '').slice(0, 160),
        amount: l.amount,
    }));
    const prompt = [
        'You categorise bank movements of a French physiotherapy / osteopathy clinic (cabinet de kinésithérapie in Paris).',
        `Income categories: ${CATEGORIES.income.join(' | ')}`,
        `Expense categories: ${CATEGORIES.expense.join(' | ')}`,
        'Rules: use exactly one category from the list matching the direction. Transfers received from private persons are usually "Patient transfers".',
        `If you are not reasonably sure, use "${UNCATEGORISED}". Give a short reason (max 12 words, English).`,
        'Return JSON: {"results":[{"i":0,"category":"...","reason":"..."}]}',
        `Movements: ${JSON.stringify(items)}`,
    ].join('\n');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
        const response = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
            body: JSON.stringify({
                model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
                temperature: 0,
                response_format: { type: 'json_object' },
                messages: [{ role: 'user', content: prompt }],
            }),
            signal: controller.signal,
        });
        if (!response.ok) {
            console.error('AI categorisation failed:', response.status);
            return new Map();
        }
        const body = await response.json();
        const parsed = JSON.parse(body.choices?.[0]?.message?.content || '{}');
        const out = new Map();
        for (const r of parsed.results || []) {
            const line = lines[r.i];
            if (line && isValidCategory(line.direction, r.category) && r.category !== UNCATEGORISED) {
                out.set(r.i, { category: r.category, reason: String(r.reason || '').slice(0, 120) });
            }
        }
        return out;
    } catch (e) {
        console.error('AI categorisation error:', e.message);
        return new Map();
    } finally {
        clearTimeout(timer);
    }
}

module.exports = { CATEGORIES, UNCATEGORISED, isValidCategory, counterpartyKey, ruleCategory, aiCategories };
