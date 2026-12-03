const express = require('express');
const Transaction = require('../models/transaction');
const Client = require('../models/client');
const authentification = require('../middlewares/authentification');
const { ownershipFilter, sanitizeTransactionBody } = require('../services/ownership');
const { BadRequest, buildTransactionFilter, parsePaging, parseSortOrder, isPagedRequest } = require('../services/query');
const router = new express.Router();

// A real ObjectId string is exactly 24 hex chars.
// (mongoose.Types.ObjectId.isValid() also accepts ANY 12-character string,
// so a client named e.g. "Juan Morales" was mistaken for an id.)
function isObjectIdString(value) {
    return typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value);
}

// Helper function to create client if it doesn't exist.
// Suppliers are stored as free text on the transaction, not as Client documents.
async function handleClientCreation(clientValue, typeOfClient) {
    if (typeOfClient === 'supplier') {
        return typeof clientValue === 'string' ? clientValue.trim() : clientValue;
    }

    // If clientValue is an ObjectId string, it's an existing client
    if (isObjectIdString(clientValue)) {
        return clientValue;
    }

    // If clientValue is a string, it's a new client name - create the client
    if (typeof clientValue === 'string' && clientValue.trim()) {
        const clientName = clientValue.trim();
        
        // Split name into first and last name (assume last name is first word, rest is first name)
        const nameParts = clientName.split(' ');
        const lastName = nameParts[0] || '';
        const firstName = nameParts.slice(1).join(' ') || lastName;
        
        try {
            // Check if client already exists with this name
            const existingClient = await Client.findOne({
                firstName: firstName,
                lastName: lastName
            });
            
            if (existingClient) {
                return existingClient._id.toString();
            }
            
            // Create new client
            const newClient = new Client({
                firstName: firstName,
                lastName: lastName,
                email: `${firstName.toLowerCase()}.${lastName.toLowerCase()}@example.com`, // Temporary email
                phoneNumber: '',
                gender: '',
                birthdate: null,
                zipcode: null,
                city: '',
                address: ''
            });
            
            const savedClient = await newClient.save();
            return savedClient._id.toString();
            
        } catch (error) {
            console.error('Error creating client:', error);
            throw error;
        }
    }
    
    return clientValue;
}

// Add this new endpoint to get the last transaction index
router.get('/transactions/last-index', authentification, async (req, res, next) => {
    try {
        // Find the transaction with the highest index
        const lastTransaction = await Transaction.findOne({})
            .sort({ index: -1 }) // Sort by index in descending order
            .limit(1); // Get only one document
        
        // If no transactions exist yet, return 0
        const lastIndex = lastTransaction ? lastTransaction.index : 0;
        
        res.status(200).send({ lastIndex });
    } catch(e) {
        console.error('Error fetching last transaction index:', e);
        res.status(400).send(e);
    }
});

router.post('/transaction', authentification, async (req, res, next) => {
    try {
        const transactionData = sanitizeTransactionBody(req, req.body, { isCreate: true });

        // Handle client creation if needed
        if (transactionData.client) {
            transactionData.client = await handleClientCreation(transactionData.client, transactionData.typeOfClient);
        }
        
        const transaction = new Transaction(transactionData);
        await transaction.save();
        res.status(201).send({ transaction });
    } catch(e) {
        console.error('Error creating transaction:', e);
        res.status(400).send(e);
    }
});

router.get('/transaction', authentification, async (req, res, next) => {
    try {
        // .lean() returns plain objects instead of full Mongoose documents — much faster for
        // thousands of rows. The *DisplayName copies that used to be added here weren't used
        // by the frontend and showed up as extra table cells, so they're gone.
        const filter = buildTransactionFilter(req);

        // Paged: ?page=0&limit=100 (+ center/client/worker/service/from/to filters)
        const order = parseSortOrder(req.query);
        if (isPagedRequest(req.query)) {
            const { page, limit, skip } = parsePaging(req.query);
            const [transactions, total] = await Promise.all([
                Transaction.find(filter).sort({ date: order, _id: order }).skip(skip).limit(limit).lean(),
                Transaction.countDocuments(filter)
            ]);
            return res.status(200).send({ transactions, total, page, limit });
        }

        // Unpaged (full list) — used by the CSV export
        const transactions = await Transaction.find(filter).sort({ date: order, _id: order }).lean();
        res.status(200).send({ transactions });
    } catch(e) {
        if (e instanceof BadRequest) return res.status(400).send({ message: e.message });
        console.error('Error fetching transactions:', e);
        res.status(400).send(e);
    }
});

router.get('/transaction/:id', authentification, async (req, res, next) => {
    const transactionId = req.params.id;

    try {
        const transaction = await Transaction.findOne({ _id: transactionId, ...ownershipFilter(req) });
        
        if (!transaction) {
            return res.status(404).send({ error: 'Transaction not found' });
        }
        
        const transObj = transaction.toObject();
        
        // Ensure client names are properly exposed
        if (transObj.clientName) {
            transObj.clientDisplayName = transObj.clientName;
        }
        
        // Do the same for center and service
        if (transObj.centerName) {
            transObj.centerDisplayName = transObj.centerName;
        }
        
        if (transObj.serviceName) {
            transObj.serviceDisplayName = transObj.serviceName;
        }
        
        res.status(200).send({ transaction: transObj });
    } catch(e) {
        console.error('Error fetching transaction:', e);
        res.status(400).send(e);
    }
});

router.patch('/transaction/:id', authentification, async (req, res, next) => {
    const transactionId = req.params.id;
    const transactionModified = sanitizeTransactionBody(req, req.body, { isCreate: false });

    try {
        if (transactionModified.client) {
            const typeOfClient = transactionModified.typeOfClient
                ?? (await Transaction.findOne({ _id: transactionId, ...ownershipFilter(req) }, { typeOfClient: 1 }))?.typeOfClient;
            transactionModified.client = await handleClientCreation(transactionModified.client, typeOfClient);
        }

        const result = await Transaction.updateOne(
            { _id: transactionId, ...ownershipFilter(req) },
            { $set: transactionModified },
            { runValidators: true }
        );
        if (result.matchedCount === 0) {
            return res.status(404).send({ error: 'Transaction not found' });
        }
        const updatedTransaction = await Transaction.find({ _id: transactionId });
        res.status(200).send({ transactionId, updatedTransaction });
    } catch(e) {
        res.status(400).send(e);
    }
});

router.delete('/transaction/:id', authentification, async (req, res, next) => {
    const transactionId = req.params.id;

    try {
        const deleteInfos = await Transaction.deleteOne({ _id: transactionId, ...ownershipFilter(req) });
        if (deleteInfos.deletedCount === 0) {
            return res.status(404).send({ error: 'Transaction not found' });
        }
        res.status(200).send({ transactionId, deleteInfos });
    } catch(e) {
        res.status(400).send(e);
    }
});

router.post('/transactions/batch', authentification, async (req, res, next) => {
    try {
        // Expect an array of transaction objects in the request body
        const { transactions } = req.body;

        if (!Array.isArray(transactions)) {
            return res.status(400).send({ error: 'Expected an array of transactions' });
        }

        // Processed one at a time (not Promise.all) so that two rows with the same
        // new client name don't both create a duplicate client.
        const processedTransactions = [];
        for (const transaction of transactions) {
            // Create a sanitized copy of the transaction to avoid mutating the original
            const processedTransaction = sanitizeTransactionBody(req, transaction, { isCreate: true });

            // Handle client creation if needed
            if (processedTransaction.client) {
                processedTransaction.client = await handleClientCreation(processedTransaction.client, processedTransaction.typeOfClient);
            }
            
            // Keep the index field as provided by the frontend
            // It should already be set to the correct sequential value
            
            // Map the originalClientName to clientName if available
            if (processedTransaction.originalClientName) {
                processedTransaction.clientName = processedTransaction.originalClientName;
                // Delete the original field as it's not in our schema
                delete processedTransaction.originalClientName;
            }
            
            // Map the originalCenterName to centerName if available
            if (processedTransaction.originalCenterName) {
                processedTransaction.centerName = processedTransaction.originalCenterName;
                // Delete the original field as it's not in our schema
                delete processedTransaction.originalCenterName;
            }
            
            // Map the originalServiceName to serviceName if available
            if (processedTransaction.originalServiceName) {
                processedTransaction.serviceName = processedTransaction.originalServiceName;
                // Delete the original field as it's not in our schema
                delete processedTransaction.originalServiceName;
            }
            
            // If we have originalDateFormat, ensure it's properly handled
            if (processedTransaction.originalDateFormat) {
                // Note: We're keeping the date field as is, as it should be in ISO format
                // Delete the original field as it's not in our schema
                delete processedTransaction.originalDateFormat;
            }
            
            // Clean up any other temporary fields we might have added in the frontend
            delete processedTransaction._clientId;
            delete processedTransaction._centerId;
            delete processedTransaction._serviceId;
            delete processedTransaction._clientDisplay;
            delete processedTransaction._centerDisplay;
            delete processedTransaction._serviceDisplay;

            processedTransactions.push(processedTransaction);
        }
        
        // Create and save all transactions
        const savedTransactions = await Transaction.insertMany(processedTransactions);
        
        res.status(201).send({ 
            transactions: savedTransactions, 
            insertedCount: savedTransactions.length
        });
    } catch(e) {
        console.error('Error in batch transaction creation:', e);
        res.status(400).send(e);
    }
});

// PDF Import Endpoint - Receives data from external PDF extractor
module.exports = router;