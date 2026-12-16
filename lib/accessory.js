const mqtt = require("mqtt");
const { version } = require("../package.json");

let Service;
let Characteristic;
let FakeGatoHistoryService;
let RSSICharacteristic;
let rssiCharacteristicProps;
let LastSeenCharacteristic;
let homebridgeAPI;

const defaultTimeout = 15;

// Custom characteristics (not part of the standard HAP characteristic set),
// exposed on the temperature service for diagnostics. Fixed, hardcoded UUIDs
// so they keep their identity across Homebridge restarts.
const RSSI_CHARACTERISTIC_UUID = "d0d8b37f-dfbc-4a52-8b0f-5ff4f15c727b";
const LAST_SEEN_CHARACTERISTIC_UUID = "0005deca-a339-49e4-b63a-84328ed87443";

// -128 is the int8 floor BLE RSSI is reported in, not a tidy -100: a weak
// sensor really does report below -100 (seen: -102), and HAP rejects an
// out-of-range updateValue with "characteristic was supplied illegal value"
// rather than clamping it quietly.
const RSSI_MIN_VALUE = -128;
const RSSI_MAX_VALUE = 0;

class HygrothermographCgdk2AccessoryHandler {
  constructor(platformAccessory, config, log, matterAccessory) {
    this.platformAccessory = platformAccessory;
    this.log = log;
    this.config = config || {};
    // Undefined unless the platform's bridge has Matter enabled - see
    // HygrothermographCgdk2Platform#buildMatterAccessory.
    this.matterAccessory = matterAccessory;

    this.latestTemperature = undefined;
    this.latestHumidity = undefined;
    this.latestBatteryLevel = undefined;
    this.latestRSSI = undefined;
    this.lastUpdatedAt = undefined;
    this.lastBatchUpdatedAt = undefined;

    this.informationService = this.getInformationService();
    this.temperatureService = this.getTemperatureService();
    this.humidityService = this.getHumidityService();
    this.batteryService = this.getBatteryService();
    this.fakeGatoHistoryService = this.getFakeGatoHistoryService();

    this.temperatureMQTTTopic = undefined;
    this.humidityMQTTTopic = undefined;
    this.batteryMQTTTopic = undefined;
    this.mqttClient = this.setupMQTTClient();

    this.log.debug(`Initialized accessory for ${this.config.address}`);
  }

  setTemperature(newValue, force = false) {
    if (newValue == null) {
      return;
    }
    this.latestTemperature = newValue;
    this.lastUpdatedAt = Date.now();
    this.scheduleTimeoutCheck();
    if (this.useBatchUpdating && force === false) {
      return;
    }
    this.currentTemperatureCharacteristic.updateValue(this.temperature);
    this.temperatureStatusFaultCharacteristic.updateValue(this.statusFault);
    this.addFakeGatoHistoryEntry();
    this.publishValueToMQTT(this.temperatureMQTTTopic, this.temperature);
    this.matterAccessory?.updateTemperature(this.temperature);
  }

  get temperature() {
    if (this.hasTimedOut() || this.latestTemperature == null) {
      return;
    }
    return this.latestTemperature + this.temperatureOffset;
  }

  setHumidity(newValue, force = false) {
    if (newValue == null) {
      return;
    }
    this.latestHumidity = newValue;
    this.lastUpdatedAt = Date.now();
    this.scheduleTimeoutCheck();
    if (this.useBatchUpdating && force === false) {
      return;
    }
    this.currentHumidityCharacteristic.updateValue(this.humidity);
    this.humidityStatusFaultCharacteristic.updateValue(this.statusFault);
    this.addFakeGatoHistoryEntry();
    this.publishValueToMQTT(this.humidityMQTTTopic, this.humidity);
    this.matterAccessory?.updateHumidity(this.humidity);
  }

  get humidity() {
    if (this.hasTimedOut() || this.latestHumidity == null) {
      return;
    }
    return this.latestHumidity + this.humidityOffset;
  }

  setBatteryLevel(newValue, force = false) {
    if (newValue == null) {
      return;
    }
    this.latestBatteryLevel = newValue;
    this.lastUpdatedAt = Date.now();
    this.scheduleTimeoutCheck();
    if (this.useBatchUpdating && force === false) {
      return;
    }
    if (this.batteryLevelCharacteristic != null) {
      this.batteryLevelCharacteristic.updateValue(newValue);
      this.lowBatteryCharacteristic.updateValue(this.batteryStatus);
    }
    this.publishValueToMQTT(this.batteryMQTTTopic, this.batteryLevel);
    if (!this.isBatteryLevelDisabled) {
      this.matterAccessory?.updateBattery(
        this.batteryLevel,
        this.batteryLevelThreshold,
      );
    }
  }

  get batteryLevel() {
    if (this.hasTimedOut()) {
      return;
    }
    return this.latestBatteryLevel;
  }

  get batteryStatus() {
    let batteryStatus;
    if (this.batteryLevel == null) {
      batteryStatus = undefined;
    } else if (this.batteryLevel > this.batteryLevelThreshold) {
      batteryStatus = Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL;
    } else {
      batteryStatus = Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW;
    }
    return batteryStatus;
  }

  get batteryLevelThreshold() {
    return this.config.lowBattery ?? 10;
  }

  setRSSI(newValue) {
    if (newValue == null) {
      return;
    }
    // Some adapters report 127 ("RSSI not available" in the HCI spec) instead
    // of omitting the value. Passing that - or anything else outside the int8
    // range - straight through would both claim a perfect signal and have HAP
    // reject it as an illegal value, so drop it.
    if (newValue > RSSI_MAX_VALUE || newValue < RSSI_MIN_VALUE) {
      this.log.debug(
        `[${this.config.address}] Ignoring out-of-range RSSI reading: ${newValue} dBm`,
      );
      return;
    }
    this.latestRSSI = newValue;
    if (this.logSignalStrength) {
      this.log.info(
        `[${this.config.address}] Signal strength: ${newValue} dBm`,
      );
    }
    this.rssiCharacteristic.updateValue(newValue);
    if (this.lastUpdatedAt != null) {
      this.lastSeenCharacteristic.updateValue(this.lastUpdatedISO8601);
    }
  }

  get rssi() {
    return this.latestRSSI;
  }

  get lastSeen() {
    return this.lastUpdatedAt == null ? undefined : this.lastUpdatedISO8601;
  }

  get statusFault() {
    return this.hasTimedOut()
      ? Characteristic.StatusFault.GENERAL_FAULT
      : Characteristic.StatusFault.NO_FAULT;
  }

  get temperatureName() {
    return this.config.temperatureName || "Temperature";
  }

  get humidityName() {
    return this.config.humidityName || "Humidity";
  }

  get serialNumber() {
    return this.config.address.replace(/:/g, "");
  }

  get lastUpdatedISO8601() {
    return new Date(this.lastUpdatedAt).toISOString();
  }

  get fakeGatoStoragePath() {
    return this.config.fakeGatoStoragePath || homebridgeAPI.user.storagePath();
  }

  get timeout() {
    return this.config.timeout == null ? defaultTimeout : this.config.timeout;
  }

  get isFakeGatoEnabled() {
    return this.config.fakeGatoEnabled || false;
  }

  get useBatchUpdating() {
    return this.config.updateInterval != null;
  }

  get temperatureOffset() {
    return this.config.temperatureOffset || 0;
  }

  get humidityOffset() {
    return this.config.humidityOffset || 0;
  }

  get isBatteryLevelDisabled() {
    return this.config.disableBatteryLevel || false;
  }

  get logSignalStrength() {
    return this.config.logSignalStrength || false;
  }

  isReadyForBatchUpdate() {
    if (this.useBatchUpdating === false) {
      return false;
    }
    if (this.lastBatchUpdatedAt == null) {
      return true;
    }
    const timeoutMilliseconds = 1000 * this.config.updateInterval;
    return this.lastBatchUpdatedAt + timeoutMilliseconds <= Date.now();
  }

  // Called on every BLE advertisement seen for this sensor (not just when a
  // value changes). setTemperature/setHumidity/setBatteryLevel already
  // recorded the latest raw values but, when updateInterval is configured,
  // held off pushing them anywhere (see the useBatchUpdating guard in each
  // setter). This is what actually flushes them on schedule.
  flushBatchedUpdate() {
    if (this.isReadyForBatchUpdate() === false) {
      return;
    }
    this.log.debug("Batch updating values");
    this.lastBatchUpdatedAt = Date.now();
    // setTemperature/setHumidity treat their argument as the raw reading and
    // re-derive the offset-adjusted value themselves (via the temperature/
    // humidity getters) for whatever they push. Passing the getters' own
    // already-offset output back in here, as this used to, made setTemperature
    // store it as `latestTemperature` and apply the offset a second time on
    // top of it for every consumer that reads the getter afterwards within
    // the same call (Fakegato, MQTT, Matter) - compounding further on every
    // subsequent flush.
    this.setTemperature(this.latestTemperature, true);
    this.setHumidity(this.latestHumidity, true);
    this.setBatteryLevel(this.latestBatteryLevel, true);
  }

  // Checked by several getters (temperature, humidity, batteryLevel,
  // statusFault), all of which can be read multiple times per single sensor
  // update (e.g. a batch flush reads all three). Without tracking which
  // lastUpdatedAt we already warned about, a stale sensor would log this
  // warning repeatedly on every one of those reads instead of once.
  hasTimedOut() {
    if (this.timeout === 0 || this.lastUpdatedAt == null) {
      return false;
    }
    const timeoutMilliseconds = 1000 * 60 * this.timeout;
    const timedOut = this.lastUpdatedAt <= Date.now() - timeoutMilliseconds;
    if (timedOut && this.timeoutWarnedFor !== this.lastUpdatedAt) {
      this.timeoutWarnedFor = this.lastUpdatedAt;
      this.log.warn(
        `[${this.config.address}] Timed out, last update: ${this.lastUpdatedISO8601}`,
      );
    }
    return timedOut;
  }

  // HomeKit only re-reads a characteristic when a controller asks for it,
  // and Matter has no per-read callback at all for these report-only
  // clusters: both just show whatever was last pushed. When a sensor goes
  // silent nothing else would push, so the Home app would show no fault and
  // a Matter tile would freeze on its last reading. Rescheduled on every
  // fresh reading (see the setters); fires only if none arrives before
  // `timeout` elapses.
  scheduleTimeoutCheck(delayMilliseconds = 1000 * 60 * this.timeout) {
    if (this.timeout === 0) {
      return;
    }
    clearTimeout(this.timeoutTimer);
    this.timeoutTimer = setTimeout(
      () => this.checkTimeout(),
      delayMilliseconds,
    );
    if (typeof this.timeoutTimer.unref === "function") {
      this.timeoutTimer.unref();
    }
  }

  checkTimeout() {
    if (this.lastUpdatedAt == null) {
      return;
    }
    if (!this.hasTimedOut()) {
      // A timer can fire a moment before Date.now() reaches the deadline, and
      // a wall-clock step back (NTP) moves the deadline later. Check again
      // when it's actually due instead of never checking again. Capped so a
      // large clock jump can't push the next check out indefinitely.
      const timeoutMilliseconds = 1000 * 60 * this.timeout;
      const remaining = this.lastUpdatedAt + timeoutMilliseconds - Date.now();
      this.scheduleTimeoutCheck(
        Math.min(Math.max(remaining, 1000), timeoutMilliseconds),
      );
      return;
    }
    this.pushTimedOutState();
  }

  pushTimedOutState() {
    const fault = Characteristic.StatusFault.GENERAL_FAULT;
    this.temperatureStatusFaultCharacteristic.updateValue(fault);
    this.humidityStatusFaultCharacteristic.updateValue(fault);
    // An Error marks the reading as unavailable, which the Home app shows as
    // "Not Responding" - the same result a read of a timed-out value gives.
    const unavailable = new Error("Sensor timed out");
    this.currentTemperatureCharacteristic.updateValue(unavailable);
    this.currentHumidityCharacteristic.updateValue(unavailable);
    if (this.matterAccessory != null) {
      this.matterAccessory.updateTemperature(null);
      this.matterAccessory.updateHumidity(null);
      if (!this.isBatteryLevelDisabled) {
        this.matterAccessory.updateBattery(null);
      }
    }
  }

  addFakeGatoHistoryEntry() {
    if (
      !this.isFakeGatoEnabled ||
      this.temperature == null ||
      this.humidity == null
    ) {
      return;
    }
    this.fakeGatoHistoryService.addEntry({
      time: new Date().getTime() / 1000,
      temp: this.temperature,
      humidity: this.humidity,
    });
  }

  setupMQTTClient() {
    const config = this.config.mqtt;
    if (config == null || config.url == null) {
      return;
    }
    const {
      temperatureTopic,
      humidityTopic,
      batteryTopic,
      url,
      ...mqttOptions
    } = config;

    this.temperatureMQTTTopic = temperatureTopic;
    this.humidityMQTTTopic = humidityTopic;
    this.batteryMQTTTopic = batteryTopic;

    const client = mqtt.connect(url, mqttOptions);
    let errorLogged = false;
    client.on("connect", () => {
      errorLogged = false;
      this.log.info("MQTT Client connected.");
    });
    client.on("reconnect", () => {
      this.log.debug("MQTT Client reconnecting.");
    });
    client.on("close", () => {
      this.log.debug("MQTT Client disconnected");
    });
    // mqtt.js reconnects on its own after an error (a broker restart, a
    // dropped connection); ending the client here would stop publishing for
    // the rest of the run. Logged once per outage, not on every retry. The
    // platform ends the client on shutdown.
    client.on("error", (error) => {
      if (errorLogged) {
        this.log.debug(`MQTT Client error: ${error.message}`);
        return;
      }
      errorLogged = true;
      this.log.error(`MQTT Client error: ${error.message}`);
    });
    return client;
  }

  publishValueToMQTT(topic, value) {
    if (
      this.mqttClient == null ||
      this.mqttClient.connected === false ||
      topic == null ||
      value == null
    ) {
      return;
    }
    this.mqttClient.publish(topic, String(value), {
      qos: this.config.mqtt.qos || 0,
      retain: this.config.mqtt.retain || false,
    });
  }

  getFakeGatoHistoryService() {
    if (!this.isFakeGatoEnabled) {
      return;
    }
    const existing = this.platformAccessory.getService(FakeGatoHistoryService);
    if (existing != null) {
      return existing;
    }
    const serialNumber = this.serialNumber || this.constructor.name;
    const filename = `fakegato-history_${serialNumber}.json`;
    const path = this.fakeGatoStoragePath;
    const service = new FakeGatoHistoryService("room", this.platformAccessory, {
      filename,
      path,
      storage: "fs",
      ...this.config.fakeGatoOptions,
    });
    this.platformAccessory.addService(service);
    return service;
  }

  getInformationService() {
    const service =
      this.platformAccessory.getService(Service.AccessoryInformation) ||
      this.platformAccessory.addService(Service.AccessoryInformation);
    service
      .setCharacteristic(Characteristic.Manufacturer, "Cleargrass Inc")
      .setCharacteristic(Characteristic.Model, "CGDK2")
      .setCharacteristic(Characteristic.FirmwareRevision, version)
      .setCharacteristic(Characteristic.SerialNumber, this.serialNumber);
    return service;
  }

  onCharacteristicGetValue(field, callback) {
    const value = this[field];
    if (value == null) {
      callback(new Error(`Undefined characteristic value for ${field}`));
    } else {
      callback(null, value);
    }
  }

  getTemperatureService() {
    const temperatureService =
      this.platformAccessory.getService(Service.TemperatureSensor) ||
      this.platformAccessory.addService(
        Service.TemperatureSensor,
        this.temperatureName,
      );
    // Cached so setTemperature/setRSSI (called on every sensor reading) can
    // push updates directly instead of re-resolving the characteristic by
    // UUID through getCharacteristic() every time.
    this.currentTemperatureCharacteristic = temperatureService
      .getCharacteristic(Characteristic.CurrentTemperature)
      .on("get", this.onCharacteristicGetValue.bind(this, "temperature"))
      .setProps({ minValue: -10, maxValue: 60 });
    this.temperatureStatusFaultCharacteristic = temperatureService
      .getCharacteristic(Characteristic.StatusFault)
      .on("get", this.onCharacteristicGetValue.bind(this, "statusFault"));
    // setProps here rather than relying on the constructor alone: a cached
    // accessory is restored with its characteristics - and the props an older
    // version serialized into Homebridge's accessory cache, such as the old
    // minValue of -100 - already in place, so getCharacteristic reuses that
    // instance and RSSICharacteristic's constructor never runs for it.
    this.rssiCharacteristic = temperatureService
      .getCharacteristic(RSSICharacteristic)
      .setProps(rssiCharacteristicProps)
      .on("get", this.onCharacteristicGetValue.bind(this, "rssi"));
    this.lastSeenCharacteristic = temperatureService
      .getCharacteristic(LastSeenCharacteristic)
      .on("get", this.onCharacteristicGetValue.bind(this, "lastSeen"));
    return temperatureService;
  }

  getHumidityService() {
    const humidityService =
      this.platformAccessory.getService(Service.HumiditySensor) ||
      this.platformAccessory.addService(
        Service.HumiditySensor,
        this.humidityName,
      );
    this.currentHumidityCharacteristic = humidityService
      .getCharacteristic(Characteristic.CurrentRelativeHumidity)
      .on("get", this.onCharacteristicGetValue.bind(this, "humidity"));
    this.humidityStatusFaultCharacteristic = humidityService
      .getCharacteristic(Characteristic.StatusFault)
      .on("get", this.onCharacteristicGetValue.bind(this, "statusFault"));
    return humidityService;
  }

  getBatteryService() {
    const existing = this.platformAccessory.getService(Service.Battery);
    if (this.isBatteryLevelDisabled) {
      if (existing != null) {
        this.platformAccessory.removeService(existing);
      }
      this.batteryLevelCharacteristic = undefined;
      this.lowBatteryCharacteristic = undefined;
      return undefined;
    }
    // hap-nodejs 2.x (Homebridge 2.0) removed the "BatteryService" alias in
    // favor of "Battery"; the "Battery" name has existed since hap-nodejs
    // 0.x, so using it here keeps this working on both Homebridge 1.x and 2.x.
    const batteryService =
      existing || this.platformAccessory.addService(Service.Battery, "Battery");
    this.batteryLevelCharacteristic = batteryService
      .getCharacteristic(Characteristic.BatteryLevel)
      .on("get", this.onCharacteristicGetValue.bind(this, "batteryLevel"));
    batteryService.setCharacteristic(
      Characteristic.ChargingState,
      Characteristic.ChargingState.NOT_CHARGEABLE,
    );
    this.lowBatteryCharacteristic = batteryService
      .getCharacteristic(Characteristic.StatusLowBattery)
      .on("get", this.onCharacteristicGetValue.bind(this, "batteryStatus"));
    return batteryService;
  }
}

module.exports = (homebridge) => {
  FakeGatoHistoryService = require("fakegato-history")(homebridge);
  Service = homebridge.hap.Service;
  Characteristic = homebridge.hap.Characteristic;
  homebridgeAPI = homebridge;

  // HAP-NodeJS 2.x (Homebridge 2.0) dropped the `Characteristic.Formats`/
  // `Characteristic.Perms` aliases; Formats/Perms are only ever available as
  // top-level `hap` exports, on both HAP-NodeJS 1.x and 2.x.
  const { Formats, Perms } = homebridge.hap;

  rssiCharacteristicProps = {
    format: Formats.INT,
    perms: [Perms.PAIRED_READ, Perms.NOTIFY],
    minValue: RSSI_MIN_VALUE,
    maxValue: RSSI_MAX_VALUE,
  };

  RSSICharacteristic = class extends Characteristic {
    constructor() {
      super("Signal Strength (RSSI)", RSSI_CHARACTERISTIC_UUID);
      this.setProps(rssiCharacteristicProps);
      this.value = this.getDefaultValue();
    }
  };
  RSSICharacteristic.UUID = RSSI_CHARACTERISTIC_UUID;

  LastSeenCharacteristic = class extends Characteristic {
    constructor() {
      super("Last Seen", LAST_SEEN_CHARACTERISTIC_UUID);
      this.setProps({
        format: Formats.STRING,
        perms: [Perms.PAIRED_READ, Perms.NOTIFY],
      });
      this.value = this.getDefaultValue();
    }
  };
  LastSeenCharacteristic.UUID = LAST_SEEN_CHARACTERISTIC_UUID;

  return {
    HygrothermographCgdk2AccessoryHandler,
    RSSICharacteristic,
    LastSeenCharacteristic,
  };
};
