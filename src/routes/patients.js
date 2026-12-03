// Patient medical records: profile (one per client), treatment sessions and documents (X-rays, reports...).
//
// GET    /patients/summary                    -> per client: sessions, last session, last pain, last visit
// GET    /patients/:clientId                  -> { client, profile, sessions, files }
// PUT    /patients/:clientId/profile          -> create/update the medical profile
// POST   /patients/:clientId/sessions         -> add a session
// PUT    /patients/sessions/:id               -> edit a session
// DELETE /patients/sessions/:id               -> delete a session (admin or author)
// POST   /patients/:clientId/files            -> upload a document (multipart field "file")
// GET    /patients/files/:id                  -> download / view a document
// DELETE /patients/files/:id                  -> delete a document (admin or uploader)
// POST   /patients/transcribe                 -> dictation: audio -> text (mode=session also splits it into the session fields)
//
// Documents are stored in MongoDB (GridFS bucket "patientFiles") because Render's disk is wiped on
// every deploy. Every route requires login: medical data is never public.
const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const Client = require('../models/client');
const Transaction = require('../models/transaction');
const PatientProfile = require('../models/patientProfile');
const PatientSession = require('../models/patientSession');
const authentification = require('../middlewares/authentification');
const { transcribe, structureSession, TranscriptionError } = require('../services/transcription');
const router = new express.Router();

const MAX_FILE_MB = 20;
const ALLOWED_TYPES = /^(image\/(jpeg|png|webp|gif|heic|heif)|application\/pdf|application\/dicom)$/;
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 1 },
});

const FILE_CATEGORIES = ['X-ray', 'MRI', 'CT scan', 'Ultrasound', 'Medical report', 'Prescription', 'Photo', 'Other'];

const PROFILE_FIELDS = [
    'occupation', 'activityLevel', 'sports', 'dominantSide', 'heightCm', 'weightKg',
    'mainComplaint', 'onsetDate', 'goals',
    'conditions', 'medicalHistory', 'surgeries', 'medications', 'allergies', 'previousInjuries', 'familyHistory', 'redFlags',
    'referredBy', 'doctorName', 'emergencyContactName', 'emergencyContactPhone',
    'consentGiven', 'consentDate', 'generalNotes',
];

const SESSION_FIELDS = [
    'date', 'worker', 'center', 'reason', 'painLevel', 'painPoints', 'painTypes', 'evolution',
    'subjective', 'objective', 'diagnosis', 'treatments', 'treatmentNotes', 'notes',
    'homeExercises', 'plan', 'nextAppointment',
];

class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

const isObjectId = (value) => typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value);
const isAdmin = (user) => user && user.isAdmin === true;
const userName = (user) => `${user.firstName || ''} ${user.lastName || ''}`.trim();

function bucket() {
    return new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'patientFiles' });
}

function pick(body, fields) {
    const out = {};
    for (const field of fields) {
        if (body[field] !== undefined) out[field] = body[field];
    }
    return out;
}

// Empty strings for optional dates/numbers mean "not set"
function cleanEmpty(doc, keys) {
    for (const key of keys) {
        if (doc[key] === '' || doc[key] === null) doc[key] = undefined;
    }
    return doc;
}

function cleanSession(body) {
    const doc = cleanEmpty(pick(body, SESSION_FIELDS), ['painLevel', 'nextAppointment', 'date']);
    if (Array.isArray(doc.painPoints)) {
        doc.painPoints = doc.painPoints
            .filter((p) => p && typeof p.region === 'string')
            .map((p) => ({ region: String(p.region), label: String(p.label || ''), intensity: Math.min(10, Math.max(0, Number(p.intensity) || 0)) }));
    }
    for (const key of ['painTypes', 'treatments']) {
        if (doc[key] !== undefined) doc[key] = Array.isArray(doc[key]) ? doc[key].map(String) : [];
    }
    return doc;
}

async function requireClient(clientId) {
    if (!isObjectId(clientId)) throw new HttpError(400, 'Invalid client id');
    const client = await Client.findById(clientId).lean();
    if (!client) throw new HttpError(404, 'Client not found');
    return client;
}

function sendError(res, e, what) {
    if (e instanceof HttpError) return res.status(e.status).send({ message: e.message });
    if (e instanceof mongoose.Error.ValidationError || e instanceof mongoose.Error.CastError) {
        return res.status(400).send({ message: e.message });
    }
    if (e instanceof multer.MulterError) {
        return res.status(400).send({ message: e.code === 'LIMIT_FILE_SIZE' ? `File is larger than ${MAX_FILE_MB} MB` : e.message });
    }
    console.error(`Error ${what}:`, e);
    res.status(500).send({ message: `Failed ${what}` });
}

function fileInfo(file) {
    const meta = file.metadata || {};
    return {
        _id: file._id,
        filename: meta.originalName || file.filename,
        contentType: meta.contentType || '',
        size: file.length,
        uploadDate: file.uploadDate,
        category: meta.category || 'Other',
        description: meta.description || '',
        documentDate: meta.documentDate || null,
        session: meta.session || '',
        uploadedBy: meta.uploadedBy || '',
        uploadedByName: meta.uploadedByName || '',
    };
}

// ---- Summary for the patient list ----
router.get('/patients/summary', authentification, async (req, res) => {
    try {
        const [sessions, visits] = await Promise.all([
            PatientSession.aggregate([
                { $sort: { date: -1 } },
                { $group: { _id: '$client', sessions: { $sum: 1 }, lastSession: { $first: '$date' }, lastPain: { $first: '$painLevel' } } },
            ]),
            Transaction.aggregate([
                { $match: { typeOfTransaction: 'revenue', typeOfClient: 'client', client: { $nin: [null, ''] } } },
                { $group: { _id: '$client', visits: { $sum: 1 }, lastVisit: { $max: '$date' } } },
            ]),
        ]);

        const byClient = new Map();
        for (const v of visits) byClient.set(v._id, { client: v._id, visits: v.visits, lastVisit: v.lastVisit, sessions: 0 });
        for (const s of sessions) {
            const row = byClient.get(s._id) || { client: s._id, visits: 0, lastVisit: null };
            Object.assign(row, { sessions: s.sessions, lastSession: s.lastSession, lastPain: s.lastPain ?? null });
            byClient.set(s._id, row);
        }
        res.status(200).send({ patients: [...byClient.values()] });
    } catch (e) {
        sendError(res, e, 'loading patients');
    }
});

// ---- Full patient record ----
router.get('/patients/:clientId', authentification, async (req, res) => {
    try {
        const client = await requireClient(req.params.clientId);
        const [profile, sessions, files] = await Promise.all([
            PatientProfile.findOne({ client: req.params.clientId }).lean(),
            PatientSession.find({ client: req.params.clientId }).sort({ date: -1, _id: -1 }).lean(),
            bucket().find({ 'metadata.client': req.params.clientId }).sort({ uploadDate: -1 }).toArray(),
        ]);
        res.status(200).send({ client, profile, sessions, files: files.map(fileInfo) });
    } catch (e) {
        sendError(res, e, 'loading patient');
    }
});

// ---- Profile ----
router.put('/patients/:clientId/profile', authentification, async (req, res) => {
    try {
        await requireClient(req.params.clientId);
        const update = cleanEmpty(pick(req.body || {}, PROFILE_FIELDS), ['onsetDate', 'consentDate', 'heightCm', 'weightKg']);
        for (const key of ['conditions', 'redFlags']) {
            if (update[key] !== undefined) update[key] = Array.isArray(update[key]) ? update[key].map(String) : [];
        }
        // Record when consent was first given
        if (update.consentGiven === true && !update.consentDate) update.consentDate = new Date();

        const profile = await PatientProfile.findOneAndUpdate(
            { client: req.params.clientId },
            { $set: { ...update, updatedBy: String(req.user._id) }, $setOnInsert: { client: req.params.clientId } },
            { new: true, upsert: true, runValidators: true }
        ).lean();
        res.status(200).send({ profile });
    } catch (e) {
        sendError(res, e, 'saving profile');
    }
});

// ---- Sessions ----
router.post('/patients/:clientId/sessions', authentification, async (req, res) => {
    try {
        await requireClient(req.params.clientId);
        const doc = cleanSession(req.body || {});
        const session = await PatientSession.create({
            worker: String(req.user._id),
            ...doc,
            client: req.params.clientId,
            createdBy: String(req.user._id),
            updatedBy: String(req.user._id),
        });
        res.status(201).send({ session });
    } catch (e) {
        sendError(res, e, 'saving session');
    }
});

router.put('/patients/sessions/:id', authentification, async (req, res) => {
    try {
        if (!isObjectId(req.params.id)) throw new HttpError(400, 'Invalid session id');
        const session = await PatientSession.findById(req.params.id);
        if (!session) throw new HttpError(404, 'Session not found');
        Object.assign(session, cleanSession(req.body || {}), { updatedBy: String(req.user._id) });
        await session.save();
        res.status(200).send({ session });
    } catch (e) {
        sendError(res, e, 'saving session');
    }
});

router.delete('/patients/sessions/:id', authentification, async (req, res) => {
    try {
        if (!isObjectId(req.params.id)) throw new HttpError(400, 'Invalid session id');
        const session = await PatientSession.findById(req.params.id);
        if (!session) throw new HttpError(404, 'Session not found');
        if (!isAdmin(req.user) && session.createdBy !== String(req.user._id)) {
            throw new HttpError(403, 'Only an administrator or the author can delete this session');
        }
        await session.deleteOne();
        res.status(200).send({ deleted: req.params.id });
    } catch (e) {
        sendError(res, e, 'deleting session');
    }
});

// ---- Documents ----
router.post('/patients/:clientId/files', authentification, (req, res, next) => {
    upload.single('file')(req, res, (err) => (err ? sendError(res, err, 'uploading file') : next()));
}, async (req, res) => {
    try {
        await requireClient(req.params.clientId);
        if (!req.file) throw new HttpError(400, 'No file received');
        if (!ALLOWED_TYPES.test(req.file.mimetype)) throw new HttpError(400, 'Only images (JPG, PNG, WEBP, HEIC), PDF and DICOM files are allowed');

        const category = FILE_CATEGORIES.includes(req.body.category) ? req.body.category : 'Other';
        const documentDate = req.body.documentDate ? new Date(req.body.documentDate) : null;
        const metadata = {
            client: req.params.clientId,
            category,
            description: String(req.body.description || '').slice(0, 500),
            documentDate: documentDate && !isNaN(documentDate) ? documentDate : null,
            session: isObjectId(req.body.session) ? req.body.session : '',
            originalName: req.file.originalname,
            contentType: req.file.mimetype,
            uploadedBy: String(req.user._id),
            uploadedByName: userName(req.user),
        };

        const id = await new Promise((resolve, reject) => {
            const stream = bucket().openUploadStream(req.file.originalname, { metadata });
            stream.on('error', reject);
            stream.on('finish', () => resolve(stream.id));
            stream.end(req.file.buffer);
        });
        const [file] = await bucket().find({ _id: id }).toArray();
        res.status(201).send({ file: fileInfo(file) });
    } catch (e) {
        sendError(res, e, 'uploading file');
    }
});

router.get('/patients/files/:id', authentification, async (req, res) => {
    try {
        if (!isObjectId(req.params.id)) throw new HttpError(400, 'Invalid file id');
        const id = new mongoose.Types.ObjectId(req.params.id);
        const [file] = await bucket().find({ _id: id }).toArray();
        if (!file) throw new HttpError(404, 'File not found');
        const info = fileInfo(file);
        res.setHeader('Content-Type', info.contentType || 'application/octet-stream');
        res.setHeader('Content-Length', file.length);
        res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(info.filename)}`);
        res.setHeader('Cache-Control', 'private, no-store');
        bucket().openDownloadStream(id).on('error', () => res.end()).pipe(res);
    } catch (e) {
        sendError(res, e, 'loading file');
    }
});

router.delete('/patients/files/:id', authentification, async (req, res) => {
    try {
        if (!isObjectId(req.params.id)) throw new HttpError(400, 'Invalid file id');
        const id = new mongoose.Types.ObjectId(req.params.id);
        const [file] = await bucket().find({ _id: id }).toArray();
        if (!file) throw new HttpError(404, 'File not found');
        if (!isAdmin(req.user) && (file.metadata || {}).uploadedBy !== String(req.user._id)) {
            throw new HttpError(403, 'Only an administrator or the uploader can delete this file');
        }
        await bucket().delete(id);
        res.status(200).send({ deleted: req.params.id });
    } catch (e) {
        sendError(res, e, 'deleting file');
    }
});

// ---- Dictation ----
// The recording is kept in memory only (multer memoryStorage), sent for transcription and dropped when the
// request ends. It is never written to disk or the database; the transcript is returned, not stored or logged.
const MAX_AUDIO_MB = 25; // OpenAI limit
const audioUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_AUDIO_MB * 1024 * 1024, files: 1 } });

router.post('/patients/transcribe', authentification, (req, res, next) => {
    audioUpload.single('audio')(req, res, (err) => {
        if (!err) return next();
        const message = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE' ? `Recording is larger than ${MAX_AUDIO_MB} MB, please record shorter parts` : 'Invalid recording';
        res.status(400).send({ message });
    });
}, async (req, res) => {
    try {
        if (!req.file || !req.file.buffer || req.file.size === 0) throw new HttpError(400, 'No recording received');
        if (!/^audio\//.test(req.file.mimetype) && req.file.mimetype !== 'video/webm') throw new HttpError(400, 'The file is not an audio recording');
        const text = await transcribe(req.file.buffer, req.file.mimetype);
        req.file.buffer = null; // drop the audio as soon as it is transcribed
        const fields = req.body.mode === 'session' && text ? await structureSession(text) : undefined;
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).send({ text, ...(fields ? { fields } : {}) });
    } catch (e) {
        if (req.file) req.file.buffer = null;
        if (e instanceof TranscriptionError) return res.status(e.status).send({ message: e.message });
        sendError(res, e, 'transcribing');
    }
});

module.exports = router;
