require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const Prestamo = require('./Prestamo');
const { connectIBMMQ, publishEvent } = require('./config/ibmmq');

const app = express();
app.use(express.json());

const PUERTO = process.env.PORT || 3000;
// URL interna de banking-git -- usada para acreditar el desembolso en la
// cuenta destino. Dentro del cluster se usa el nombre corto del Service.
const BANKING_URL = process.env.BANKING_URL || 'http://microservice-banking-git:3000';

console.log('URI:', process.env.MONGO_URI);
mongoose.connect(process.env.MONGO_URI || 'mongodb://mongodb:27017/bankdb?retryWrites=false')
    .then(() => {
        console.log('MongoDB conectado exitosamente');
        connectIBMMQ().catch(err => {
            console.error('[IBM MQ] Failed to connect, retrying in 5s...', err.message);
            setTimeout(() => connectIBMMQ().catch(e => console.error('[IBM MQ] Reintento fallido:', e.message)), 5000);
        });
        app.listen(PUERTO, () => console.log(`Servicio de prestamos corriendo en puerto ${PUERTO}`));
    })
    .catch(err => console.error('Error de conexión:', err));

mongoose.connection.on('disconnected', () => {
    console.error('[Mongo] Desconectado - el servicio esta operando sin base de datos');
});

mongoose.connection.on('reconnected', () => {
    console.log('[Mongo] Reconectado exitosamente - servicio recuperado');
});

// Ruta de prueba
app.get('/test', (req, res) => res.json({ status: 'OK', message: 'Servicio de prestamos operativo' }));

// 1. Solicitar un prestamo nuevo (queda en estado 'pendiente')
app.post('/prestamo', async (req, res) => {
    try {
        const { accountNumber, monto, plazoMeses, tasaInteres } = req.body;

        if (typeof accountNumber !== 'string') {
            return res.status(400).json({ error: 'Formato de cuenta inválido. Se detectó un payload no permitido.' });
        }

        const montoNumerico = Number(monto);
        const plazoNumerico = Number(plazoMeses);

        if (isNaN(montoNumerico) || montoNumerico <= 0) {
            return res.status(400).json({ error: 'El monto debe ser un número válido y mayor a cero' });
        }
        if (isNaN(plazoNumerico) || plazoNumerico <= 0) {
            return res.status(400).json({ error: 'El plazo en meses debe ser un número válido y mayor a cero' });
        }

        const prestamo = await Prestamo.create({
            accountNumber,
            monto: montoNumerico,
            plazoMeses: plazoNumerico,
            tasaInteres: Number(tasaInteres) || 0,
        });

        res.status(201).json(prestamo);
    } catch (err) {
        console.error('[POST /prestamo] Error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// 2. Consultar un prestamo especifico
app.get('/prestamo/:id', async (req, res) => {
    try {
        const prestamo = await Prestamo.findById(req.params.id);
        if (!prestamo) {
            return res.status(404).json({ error: 'Prestamo no encontrado' });
        }
        res.json(prestamo);
    } catch (err) {
        console.error('[GET /prestamo/:id] Error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// 3. Listar prestamos (opcionalmente filtrados por cuenta)
app.get('/prestamo', async (req, res) => {
    try {
        const filtro = req.query.accountNumber ? { accountNumber: req.query.accountNumber } : {};
        const prestamos = await Prestamo.find(filtro).sort({ fechaSolicitud: -1 });
        res.json(prestamos);
    } catch (err) {
        console.error('[GET /prestamo] Error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// 4. Aprobar un prestamo pendiente
app.post('/prestamo/:id/aprobar', async (req, res) => {
    try {
        const prestamo = await Prestamo.findOneAndUpdate(
            { _id: req.params.id, estado: 'pendiente' },
            { estado: 'aprobado', fechaAprobacion: new Date() },
            { new: true }
        );

        if (!prestamo) {
            const existe = await Prestamo.findById(req.params.id);
            if (!existe) return res.status(404).json({ error: 'Prestamo no encontrado' });
            return res.status(400).json({ error: `El prestamo ya esta en estado '${existe.estado}', no se puede aprobar` });
        }

        res.json(prestamo);
    } catch (err) {
        console.error('[POST /prestamo/:id/aprobar] Error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// 5. Desembolsar un prestamo aprobado -- acredita el monto en banking-git
// Y publica el evento en la cola dedicada de IBM MQ.
app.post('/prestamo/:id/desembolsar', async (req, res) => {
    try {
        const prestamo = await Prestamo.findOne({ _id: req.params.id, estado: 'aprobado' });

        if (!prestamo) {
            const existe = await Prestamo.findById(req.params.id);
            if (!existe) return res.status(404).json({ error: 'Prestamo no encontrado' });
            return res.status(400).json({ error: `El prestamo esta en estado '${existe.estado}', debe estar 'aprobado' para desembolsar` });
        }

        // Acreditar el monto en la cuenta destino, llamando a banking-git.
        const respuestaDeposito = await fetch(`${BANKING_URL}/deposito`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accountNumber: prestamo.accountNumber, amount: prestamo.monto }),
        });

        if (!respuestaDeposito.ok) {
            const detalle = await respuestaDeposito.json().catch(() => ({}));
            return res.status(502).json({
                error: 'No se pudo acreditar el desembolso en banking-git -- el prestamo sigue en estado "aprobado", no se marco como desembolsado.',
                detalle,
            });
        }

        prestamo.estado = 'desembolsado';
        prestamo.fechaDesembolso = new Date();
        await prestamo.save();

        await publishEvent('prestamo.desembolsado', {
            prestamoId: prestamo._id,
            accountNumber: prestamo.accountNumber,
            monto: prestamo.monto,
            plazoMeses: prestamo.plazoMeses,
        });

        res.json(prestamo);
    } catch (err) {
        console.error('[POST /prestamo/:id/desembolsar] Error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// 6. Rechazar un prestamo pendiente
app.post('/prestamo/:id/rechazar', async (req, res) => {
    try {
        const prestamo = await Prestamo.findOneAndUpdate(
            { _id: req.params.id, estado: 'pendiente' },
            { estado: 'rechazado' },
            { new: true }
        );

        if (!prestamo) {
            const existe = await Prestamo.findById(req.params.id);
            if (!existe) return res.status(404).json({ error: 'Prestamo no encontrado' });
            return res.status(400).json({ error: `El prestamo ya esta en estado '${existe.estado}', no se puede rechazar` });
        }

        res.json(prestamo);
    } catch (err) {
        console.error('[POST /prestamo/:id/rechazar] Error:', err.message);
        res.status(500).json({ error: err.message });
    }
});
