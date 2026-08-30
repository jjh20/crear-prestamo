const mongoose = require('mongoose');

const prestamoSchema = new mongoose.Schema({
    accountNumber: { type: String, required: true },      // cuenta destino del desembolso
    monto: { type: Number, required: true },
    plazoMeses: { type: Number, required: true },
    tasaInteres: { type: Number, default: 0 },             // informativo, no afecta el desembolso
    estado: {
        type: String,
        enum: ['pendiente', 'aprobado', 'rechazado', 'desembolsado'],
        default: 'pendiente',
    },
    fechaSolicitud: { type: Date, default: Date.now },
    fechaAprobacion: { type: Date, default: null },
    fechaDesembolso: { type: Date, default: null },
});

module.exports = mongoose.model('Prestamo', prestamoSchema);
