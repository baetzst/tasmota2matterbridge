/*
 * Tasmota (ioBroker sonoff.x) to matterbridge-mqtt, sent through the ioBroker MQTT adapter (mqtt.x, server mode)
 *
 * Copyright (c) 2026 baetzst
 * Licensed under the MIT License: https://opensource.org/licenses/MIT
 *
 * Requirements:
 * - ioBroker Sonoff adapter (sonoff.x)
 * - ioBroker MQTT adapter (mqtt.x) in server mode, used as broker by matterbridge-mqtt
 * - Matterbridge >= 3.11.0 with plugin matterbridge-mqtt
 *
 * By default the messages are sent without the retain flag, so the broker does not keep
 * config/subscribe/state. The script therefore publishes everything again at start, when the
 * plugin reconnects to the broker and (optionally) at an interval.
 * External broker (e.g. Mosquitto): use an ioBroker MQTT adapter instance in client mode as
 * mqttAdapter, add the subscribe pattern matterbridge/+/write/root there, set pluginClientId to ''
 * and optionally try retain: true (untested).
 */

// ==================== CONFIGURATION ====================
const CONFIG = {
    sonoffAdapter: 'sonoff.0',               // CHANGE THIS!
    mqttAdapter: 'mqtt.0',                   // ioBroker MQTT adapter instance in server mode = the broker (CHANGE THIS!)
    baseTopic: 'matterbridge',               // = plugin setting "topic", single level without "/"

    // Matter device type: 'OnOffPlugInUnit' (outlet), 'OnOffLight', 'MountedOnOffControl'
    defaultDeviceType: 'OnOffPlugInUnit',
    // Automatic detection: if the device name contains one of these words (case-insensitive), it becomes a light
    lightKeywords: ['licht', 'beleuchtung', 'lampe', 'leuchte', 'light', 'lamp'],
    lightDeviceType: 'OnOffLight',
    // Explicit overrides win over the detection, per Tasmota device or per relay,
    // e.g. { 'Mueckenstecker': 'OnOffPlugInUnit', 'Dual_1': 'OnOffLight' }
    deviceTypes: {},

    // Detect a Matterbridge restart: the plugin shows up in the client list of the MQTT server (state info.connection)
    pluginClientId: 'matterbridge-mqtt',     // = plugin setting "clientId" (set it there!), '' = off
    republishMinutes: 5,                     // republish everything every N minutes (0 = off)
    retain: false,                           // send with the retain flag (untested, mainly for an external broker)
    publishDelayMs: 150,                     // pause between MQTT messages

    removeAll: false,                        // true = remove all devices created by this script (empty config)
    debug: false,
};

// ==================== GLOBALS ====================
const PREFIX = 'tasmota_';
const devices = new Map();      // deviceId -> device
const byPowerState = new Map(); // ioBroker state id -> device
let ready = false;
let publishing = false;
let pendingPublish = false;
let pluginConnected = false;
let stopped = false;
let firstPublish = true;

const logDebug = (msg) => { if (CONFIG.debug) log(msg); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const topicOf = (deviceId, sub) => `${CONFIG.baseTopic}/${deviceId}/${sub}/root`;
const toBool = (v) => v === true || v === 'true' || v === 1 || v === 'ON';
const val = (id) => (existsState(id) ? getState(id).val : null);
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Matter limits nodeLabel to 32 bytes
function label(name, suffix) {
    let base = name;
    while (Buffer.byteLength(base + suffix, 'utf8') > 32) base = base.slice(0, -1);
    return base + suffix;
}

function detectType(name) {
    const lower = name.toLowerCase();
    return CONFIG.lightKeywords.some((word) => lower.includes(word.toLowerCase())) ? CONFIG.lightDeviceType : CONFIG.defaultDeviceType;
}

// ==================== DISCOVERY ====================
// Relay1-28 (224-251) and Relay_i1-28 (256-283)
function countRelays(name) {
    let count = 0;
    $(`${CONFIG.sonoffAdapter}.${name}.GPIO_*`).each((id) => {
        const v = val(id);
        if ((v >= 224 && v <= 251) || (v >= 256 && v <= 283)) count++;
    });
    return count;
}

function scan() {
    const names = new Set();
    $(`${CONFIG.sonoffAdapter}.*`).each((id) => {
        if (id.endsWith('.INFO.Mac')) names.add(id.split('.')[2]);
    });

    names.forEach((name) => {
        const root = `${CONFIG.sonoffAdapter}.${name}`;
        const mac = val(`${root}.INFO.Mac`);
        const relays = countRelays(name);
        if (!mac || relays < 1) {
            logDebug(`Skipping ${name} (no MAC or no relay)`);
            return;
        }
        const cleanMac = String(mac).replace(/:/g, '').toLowerCase();

        // matterbridge-mqtt has no composed devices yet: one Matter device per relay
        for (let i = 1; i <= relays; i++) {
            const multi = relays > 1;
            const powerId = `${root}.${multi ? `POWER${i}` : 'POWER'}`;
            const device = {
                id: `${PREFIX}${cleanMac}_${i}`,
                name: label(name, multi ? ` ${i}` : ''),
                type: CONFIG.deviceTypes[multi ? `${name}_${i}` : name] || CONFIG.deviceTypes[name] || detectType(name),
                serial: `${cleanMac}_${i}`,
                version: String(val(`${root}.INFO.Info1_Version`) || '1.0.0').slice(0, 64),
                powerId: powerId,
                aliveId: `${root}.alive`,
                matterValue: null,
                echoes: [],
            };
            devices.set(device.id, device);
            byPowerState.set(powerId, device);
        }
    });
    log(`Found ${devices.size} relay(s)`);
    devices.forEach((d) => logDebug(`${d.id} "${d.name}" -> ${d.type}`));
}

// ==================== MQTT (via ioBroker MQTT adapter) ====================
// One message at a time with a short pause, because bursts of messages got lost in the ioBroker MQTT server.
let queue = Promise.resolve();
function publish(topic, payload) {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    queue = queue.then(() => {
        sendTo(CONFIG.mqttAdapter, 'sendMessage2Client', { topic: topic, message: text, retain: CONFIG.retain });
        logDebug(`Publish ${topic} ${text}`);
        return sleep(CONFIG.publishDelayMs);
    });
    return queue;
}

function configPayload(d) {
    return {
        deviceTypes: [d.type, 'PowerSource'],
        clusters: {
            BridgedDeviceBasicInformation: {
                nodeLabel: d.name,
                serialNumber: d.serial,
                vendorName: 'Tasmota',
                productName: 'Tasmota Relay',
                softwareVersionString: d.version.replace(/\(.*\)/, ''),
            },
            PowerSource: { wiredCurrentType: 0 }, // AC
        },
    };
}

function publishState(d, available) {
    const on = toBool(val(d.powerId));
    const reachable = available !== undefined ? available : toBool(val(d.aliveId));
    if (d.matterValue !== on) {
        // Matterbridge reports this change back on the write topic: remember it to ignore the echo
        d.echoes.push({ value: on, until: Date.now() + 3000 });
        d.matterValue = on;
    }
    publish(topicOf(d.id, 'state'), {
        OnOff: { onOff: on },
        BridgedDeviceBasicInformation: { reachable: reachable },
    });
}

// config first, then subscribe (the device must exist by then), then state
async function publishAll() {
    if (publishing) {
        pendingPublish = true;
        return;
    }
    publishing = true;
    ready = false;
    try {
        devices.forEach((d) => publish(topicOf(d.id, 'config'), configPayload(d)));
        await queue;
        await sleep(5000); // registration runs asynchronously in the plugin
        if (stopped) return;

        devices.forEach((d) => publish(topicOf(d.id, 'subscribe'), { OnOff: ['onOff'] }));
        await queue;
        await sleep(1000);

        ready = true;
        devices.forEach((d) => publishState(d));
        await queue;
        // Log only the first run (or every run with debug on), the periodic republish stays silent
        if (firstPublish || CONFIG.debug) log(`Published ${devices.size} device(s)`);
        firstPublish = false;
    } finally {
        publishing = false;
        if (pendingPublish && !stopped) {
            pendingPublish = false;
            publishAll();
        }
    }
}

function removeAll() {
    devices.forEach((d) => publish(topicOf(d.id, 'config'), ''));
    log(`Removed ${devices.size} device(s). Set removeAll back to false.`);
}

// Command from the Matterbridge controller (state <mqttAdapter>.<base>.<id>.write.root, created by the MQTT server)
function handleWrite(deviceId, text) {
    // The MQTT server may replay the last stored write value: ignore it until everything is published
    if (!ready) return;
    const d = devices.get(deviceId);
    if (!d) return;
    let value;
    try {
        value = JSON.parse(text)?.OnOff?.onOff;
    } catch (e) {
        log(`Invalid payload for ${deviceId}: ${e.message}`, 'warn');
        return;
    }
    if (typeof value !== 'boolean') return;

    d.echoes = d.echoes.filter((e) => e.until > Date.now());
    const echo = d.echoes.findIndex((e) => e.value === value);
    if (echo >= 0) {
        d.echoes.splice(echo, 1);
        return;
    }
    d.matterValue = value;
    if (toBool(val(d.powerId)) !== value) setState(d.powerId, value);
}

// ==================== START / STOP ====================
scan();

const sonoffRe = escapeRe(CONFIG.sonoffAdapter);
on({ id: new RegExp(`^${sonoffRe}\\.[^.]+\\.POWER\\d*$`), change: 'ne' }, (obj) => {
    const d = byPowerState.get(obj.id);
    if (d && ready) publishState(d);
});

on({ id: new RegExp(`^${sonoffRe}\\.[^.]+\\.alive$`), change: 'ne' }, (obj) => {
    if (!ready) return;
    devices.forEach((d) => {
        if (d.aliveId === obj.id) publishState(d, toBool(obj.state.val));
    });
});

on({ id: new RegExp(`^${escapeRe(CONFIG.mqttAdapter)}\\.${escapeRe(CONFIG.baseTopic)}\\.([^.]+)\\.write\\.root$`), change: 'any' }, (obj) => {
    const deviceId = obj.id.split('.')[obj.id.split('.').length - 3];
    handleWrite(deviceId, String(obj.state.val));
});

// Matterbridge restarted: the plugin shows up in the broker's client list again
if (CONFIG.pluginClientId) {
    const clientsId = `${CONFIG.mqttAdapter}.info.connection`;
    const hasPlugin = () => String(val(clientsId) || '').split(',').map((c) => c.trim()).includes(CONFIG.pluginClientId);
    pluginConnected = hasPlugin();
    log(`Broker clients: "${val(clientsId)}" (looking for "${CONFIG.pluginClientId}")`);
    on({ id: clientsId, change: 'any' }, () => {
        const present = hasPlugin();
        if (present && !pluginConnected) {
            log('matterbridge-mqtt connected to the broker, publishing all devices again');
            setTimeout(publishAll, 3000); // give the plugin time to subscribe
        }
        pluginConnected = present;
    });
}

if (CONFIG.republishMinutes > 0) {
    setInterval(() => { if (ready) publishAll(); }, CONFIG.republishMinutes * 60 * 1000);
}

// Give the MQTT adapter a moment to start
setTimeout(() => {
    if (CONFIG.removeAll) removeAll();
    else publishAll();
}, 3000);

onStop((done) => {
    stopped = true;
    if (ready) devices.forEach((d) => publishState(d, false));
    queue.then(() => done());
}, 3000);
