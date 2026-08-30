// config/ibmmq.js -- Conexion a IBM MQ via API REST de mensajeria,
// mismo patron ya usado en banking-git, multimoneda, y notification-service.
//
// Este microservicio es PRODUCTOR unicamente -- publica un evento cuando
// un prestamo se desembolsa, en su propia cola dedicada (DEV.QUEUE.7),
// para que cualquier otro microservicio que quiera reaccionar a
// desembolsos pueda escucharla sin competir con las demas colas ya en uso.

const IBM_MQ_REST_URL = process.env.IBM_MQ_REST_URL || 'https://ibm-mq-qa:9443';
const IBM_MQ_QMGR = process.env.IBM_MQ_QMGR || 'QM1';
const IBM_MQ_QUEUE = process.env.IBM_MQ_QUEUE || 'DEV.QUEUE.7';
const IBM_MQ_USUARIO = process.env.IBM_MQ_USUARIO || 'app';
const IBM_MQ_PASSWORD = process.env.IBM_MQ_PASSWORD || 'passw0rd123';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

function _authHeader() {
    const auth = Buffer.from(`${IBM_MQ_USUARIO}:${IBM_MQ_PASSWORD}`).toString('base64');
    return `Basic ${auth}`;
}

async function connectIBMMQ() {
    try {
        const respuesta = await fetch(`${IBM_MQ_REST_URL}/ibmmq/rest/v2/admin/installation`, {
            headers: { Authorization: _authHeader() },
        });
        if (respuesta.status < 500) {
            console.log('[IBM MQ] Connected -- servidor mqweb responde en', IBM_MQ_REST_URL);
        } else {
            throw new Error(`status ${respuesta.status}`);
        }
    } catch (err) {
        console.error('[IBM MQ] Failed to connect, retrying in 5s...', err.message);
        setTimeout(connectIBMMQ, 5000);
    }
}

async function publishEvent(routingKey, payload) {
    const mensaje = JSON.stringify({
        ...payload,
        routingKey,
        timestamp: new Date().toISOString(),
    });

    const url = `${IBM_MQ_REST_URL}/ibmmq/rest/v2/messaging/qmgr/${IBM_MQ_QMGR}/queue/${IBM_MQ_QUEUE}/message`;

    try {
        const respuesta = await fetch(url, {
            method: 'POST',
            headers: {
                Authorization: _authHeader(),
                'Content-Type': 'text/plain;charset=utf-8',
                'ibm-mq-rest-csrf-token': 'app-microservicio',
            },
            body: mensaje,
        });
        if (!respuesta.ok) {
            console.error('[IBM MQ] No se pudo publicar el evento:', routingKey, '-- status', respuesta.status);
            return false;
        }
        return true;
    } catch (err) {
        console.error('[IBM MQ] Error publicando evento:', routingKey, err.message);
        return false;
    }
}

module.exports = { connectIBMMQ, publishEvent };
