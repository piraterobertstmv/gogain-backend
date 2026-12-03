const mongoose = require('mongoose');

// Medical file of a client (one per client). Session-by-session follow-up lives in PatientSession.
const patientProfileSchema = new mongoose.Schema({
    client: { type: String, required: true, unique: true, index: true },

    // Background
    occupation: { type: String, trim: true, default: '' },
    activityLevel: { type: String, trim: true, default: '' },     // sedentary | light | moderate | active | athlete
    sports: { type: String, trim: true, default: '' },
    dominantSide: { type: String, trim: true, default: '' },      // right | left | ambidextrous
    heightCm: { type: Number, min: 0, max: 300 },
    weightKg: { type: Number, min: 0, max: 500 },

    // Reason for coming
    mainComplaint: { type: String, trim: true, default: '' },
    onsetDate: { type: Date },
    goals: { type: String, trim: true, default: '' },

    // Medical history
    conditions: { type: [String], default: [] },
    medicalHistory: { type: String, trim: true, default: '' },
    surgeries: { type: String, trim: true, default: '' },
    medications: { type: String, trim: true, default: '' },
    allergies: { type: String, trim: true, default: '' },
    previousInjuries: { type: String, trim: true, default: '' },
    familyHistory: { type: String, trim: true, default: '' },
    redFlags: { type: [String], default: [] },

    // Referral & contacts
    referredBy: { type: String, trim: true, default: '' },
    doctorName: { type: String, trim: true, default: '' },
    emergencyContactName: { type: String, trim: true, default: '' },
    emergencyContactPhone: { type: String, trim: true, default: '' },

    // Consent to process health data (GDPR)
    consentGiven: { type: Boolean, default: false },
    consentDate: { type: Date },

    generalNotes: { type: String, trim: true, default: '' },
    updatedBy: { type: String, default: '' },
}, {
    collection: 'patientprofiles',
    timestamps: true,
});

module.exports = mongoose.model('PatientProfile', patientProfileSchema);
