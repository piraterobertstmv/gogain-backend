// Speech-to-text for session notes (Patients → New session).
// The audio buffer only lives in memory for the duration of the request: it is sent to OpenAI for
// transcription and then discarded — never written to disk or the database, and transcripts are not logged.

const TRANSCRIBE_MODEL = process.env.OPENAI_TRANSCRIBE_MODEL || 'gpt-4o-mini-transcribe';
const STRUCTURE_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';

// Must match the options of the session form (frontend services/patients.ts)
const TREATMENTS = [
    'Manual therapy', 'Massage', 'Joint mobilisation', 'Manipulation', 'Myofascial release', 'Dry needling',
    'Stretching', 'Therapeutic exercise', 'Kinesio taping', 'Electrotherapy (TENS)', 'Ultrasound', 'Shockwave',
    'Heat / cold therapy', 'Radiofrequency / diathermy', 'Postural re-education', 'Advice / education',
];
const PAIN_TYPES = ['Sharp', 'Dull / aching', 'Burning', 'Stabbing', 'Throbbing', 'Tingling', 'Numbness', 'Stiffness', 'Radiating', 'Cramping'];
const TEXT_FIELDS = ['reason', 'subjective', 'objective', 'diagnosis', 'treatmentNotes', 'notes', 'homeExercises', 'plan'];

class TranscriptionError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

const EXTENSIONS = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'mp4', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav' };

function requireKey() {
    if (!process.env.OPENAI_API_KEY) throw new TranscriptionError(503, 'Transcription is not set up on the server (OPENAI_API_KEY missing)');
}

async function openai(path, init, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(`${process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'}/${path}`, {
            ...init,
            headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, ...(init.headers || {}) },
            signal: controller.signal,
        });
        if (!response.ok) {
            console.error(`OpenAI ${path} failed:`, response.status);
            throw new TranscriptionError(502, response.status === 401 ? 'The AI service rejected the API key' : 'The transcription service is unavailable, please try again');
        }
        return response.json();
    } catch (e) {
        if (e instanceof TranscriptionError) throw e;
        throw new TranscriptionError(504, e.name === 'AbortError' ? 'Transcription took too long, please try a shorter recording' : 'Could not reach the transcription service');
    } finally {
        clearTimeout(timer);
    }
}

// Audio (Buffer) -> text, in the language spoken
async function transcribe(buffer, mimeType) {
    requireKey();
    const type = String(mimeType || 'audio/webm').split(';')[0].trim().toLowerCase();
    const form = new FormData();
    form.append('file', new Blob([buffer], { type }), `dictation.${EXTENSIONS[type] || 'webm'}`);
    form.append('model', TRANSCRIBE_MODEL);
    form.append('prompt', 'Clinical session notes of a physiotherapy / osteopathy clinic in Paris (kinésithérapie, ostéopathie). The speaker may use French, Spanish or English.');
    const body = await openai('audio/transcriptions', { method: 'POST', body: form }, 120000);
    return String(body.text || '').trim();
}

// Transcript -> session fields (same language as spoken, nothing invented)
async function structureSession(transcript) {
    requireKey();
    const prompt = [
        'You turn a practitioner\'s spoken notes about a physiotherapy / osteopathy session into the fields of the session form.',
        'Keep the language of the transcript (do not translate). Use only what was said: never invent findings. Leave a field empty ("") if nothing was said for it.',
        'Write in clear clinical style; you may tidy grammar and remove filler words, but keep all clinical details (numbers, sides, tests, dosages).',
        'Fields:',
        '- reason: reason for consultation in a few words',
        '- subjective: what the patient reports (symptoms, onset, what improves/worsens, sleep, work)',
        '- objective: examination findings (posture, range of motion, strength, palpation, tests)',
        '- diagnosis: clinical impression',
        '- treatmentNotes: details of the treatment done',
        '- notes: anything else worth remembering',
        '- homeExercises: exercises and advice given for home',
        '- plan: plan for next sessions, frequency, when to re-evaluate',
        `- treatments: techniques used, only from: ${JSON.stringify(TREATMENTS)}`,
        `- painTypes: only from: ${JSON.stringify(PAIN_TYPES)}`,
        '- painLevel: overall pain 0-10 if a number was said, otherwise null',
        '- evolution: "better", "same" or "worse" compared with the last session if said, otherwise ""',
        'Return JSON with exactly these keys.',
        `Transcript: ${JSON.stringify(transcript)}`,
    ].join('\n');
    const body = await openai('chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: STRUCTURE_MODEL, temperature: 0, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: prompt }] }),
    }, 60000);

    let parsed = {};
    try { parsed = JSON.parse(body.choices?.[0]?.message?.content || '{}'); } catch { parsed = {}; }
    const fields = {};
    for (const key of TEXT_FIELDS) {
        const value = typeof parsed[key] === 'string' ? parsed[key].trim() : '';
        if (value) fields[key] = value.slice(0, 5000);
    }
    const pick = (list, allowed) => (Array.isArray(list) ? [...new Set(list.filter((v) => allowed.includes(v)))] : []);
    const treatments = pick(parsed.treatments, TREATMENTS);
    const painTypes = pick(parsed.painTypes, PAIN_TYPES);
    if (treatments.length) fields.treatments = treatments;
    if (painTypes.length) fields.painTypes = painTypes;
    const level = Number(parsed.painLevel);
    if (parsed.painLevel !== null && parsed.painLevel !== undefined && parsed.painLevel !== '' && Number.isInteger(level) && level >= 0 && level <= 10) fields.painLevel = level;
    if (['better', 'same', 'worse'].includes(parsed.evolution)) fields.evolution = parsed.evolution;
    return fields;
}

module.exports = { transcribe, structureSession, TranscriptionError };
