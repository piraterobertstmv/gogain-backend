const mongoose = require('mongoose');

// One treatment session (visit) of a patient: where it hurt, how much, what was done, what's next.
const painPointSchema = new mongoose.Schema({
    region: { type: String, required: true, trim: true },   // body-map region id, e.g. "back-lower-back-L"
    label: { type: String, trim: true, default: '' },       // human label at the time, e.g. "Left lower back"
    intensity: { type: Number, min: 0, max: 10, default: 5 },
}, { _id: false });

const patientSessionSchema = new mongoose.Schema({
    client: { type: String, required: true, index: true },
    date: { type: Date, required: true, default: Date.now },
    worker: { type: String, default: '' },   // practitioner (user id)
    center: { type: String, default: '' },   // center id

    reason: { type: String, trim: true, default: '' },          // chief complaint today
    painLevel: { type: Number, min: 0, max: 10 },               // overall pain (VAS 0–10)
    painPoints: { type: [painPointSchema], default: [] },
    painTypes: { type: [String], default: [] },                 // sharp, dull, burning, ...
    evolution: { type: String, enum: ['', 'better', 'same', 'worse'], default: '' },

    subjective: { type: String, trim: true, default: '' },      // what the patient reports
    objective: { type: String, trim: true, default: '' },       // findings: mobility, tests, palpation
    diagnosis: { type: String, trim: true, default: '' },       // clinical impression

    treatments: { type: [String], default: [] },                // techniques used
    treatmentNotes: { type: String, trim: true, default: '' },
    notes: { type: String, trim: true, default: '' },           // session notes
    homeExercises: { type: String, trim: true, default: '' },   // recommendations / exercises at home
    plan: { type: String, trim: true, default: '' },            // plan for next sessions
    nextAppointment: { type: Date },

    createdBy: { type: String, default: '' },
    updatedBy: { type: String, default: '' },
}, {
    collection: 'patientsessions',
    timestamps: true,
});

patientSessionSchema.index({ client: 1, date: -1 });

module.exports = mongoose.model('PatientSession', patientSessionSchema);
