import net from "node:net";
import { loadConfig } from "../config.js";
import { FritzTr064Client } from "../fritz/tr064-client.js";
import { createLogger } from "../logger.js";

async function checkTcpPort(host: string, port: number, timeoutMs = 2500): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.on("connect", () => done(true));
    socket.on("timeout", () => done(false));
    socket.on("error", () => done(false));
  });
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const logger = createLogger("warn");

  const tr064 = new FritzTr064Client({
    host: config.fritz.host,
    protocol: config.fritz.tr064Protocol,
    port: config.fritz.tr064Port,
    allowSelfSignedTls: config.fritz.allowSelfSignedTls,
    username: config.fritz.username,
    password: config.fritz.password,
    logger,
  });

  console.log(`\n=== FRITZ!Box TR-064 Diagnose (${config.fritz.tr064Protocol}://${config.fritz.host}:${config.fritz.tr064Port}) ===`);
  console.log(`Modus: ${config.fritz.filterMode} | Pilot-Nummer: ${config.fritz.pilotNumberNational}\n`);

  const pbIds = await tr064.getPhonebookList();
  console.log(`Gefundene Telefonbücher (${pbIds.length}):`);

  let managedFound = false;
  let phoneBlockFound = false;

  for (const id of pbIds) {
    const pb = await tr064.getPhonebook(id);
    console.log(`  - ID ${id}: "${pb.name}" (${pb.entries.length} Einträge)`);
    if (pb.name.trim().toLowerCase() === config.fritz.managedPhonebookName.trim().toLowerCase()) {
      managedFound = true;
    }
    if (pb.name.trim().toLowerCase().includes("phoneblock") || pb.name.trim().toLowerCase() === "blocklist") {
      phoneBlockFound = true;
    }
  }

  if (managedFound) {
    console.log(`\n[OK] Verwaltetes Telefonbuch "${config.fritz.managedPhonebookName}" gefunden.`);
  } else {
    console.error(
      `\n[FEHLT] Verwaltetes Telefonbuch "${config.fritz.managedPhonebookName}" existiert noch nicht in der FRITZ!Box!`,
    );
  }

  if (config.fritz.filterMode === "whitelist_first" && phoneBlockFound) {
    console.warn(
      `\n[WARNUNG] Im Modus "whitelist_first" sollte kein PhoneBlock-/Blocklist-Telefonbuch aktiv sein, da FRITZ!OS "Nicht im Telefonbuch" gegen alle Telefonbücher prüfen kann.`,
    );
  }

  const tams = await tr064.getTamList();
  console.log(`\nGefundene Anrufbeantworter (TAM):`);
  let tamConfigured = false;
  for (const tam of tams) {
    console.log(`  - TAM ${tam.index}: "${tam.name}" (aktiv=${tam.enable ? "ja" : "nein"})`);
    if (tam.index === config.fritz.tamIndex) {
      tamConfigured = true;
    }
  }

  if (tamConfigured) {
    const messages = await tr064.getTamMessageList(config.fritz.tamIndex);
    console.log(
      `[OK] Screening-AB TAM ${config.fritz.tamIndex} erreichbar (${messages.length} vorhandene Nachrichten).`,
    );
  } else {
    console.error(`[FEHLT] Screening-AB TAM ${config.fritz.tamIndex} ist in der FRITZ!Box nicht angelegt.`);
  }

  if (config.fritz.callMonitorEnabled) {
    const cmOk = await checkTcpPort(config.fritz.host, config.fritz.callMonitorPort);
    if (cmOk) {
      console.log(`[OK] CallMonitor auf ${config.fritz.host}:${config.fritz.callMonitorPort} erreichbar.`);
    } else {
      console.warn(
        `[HINWEIS] CallMonitor (Port ${config.fritz.callMonitorPort}) nicht erreichbar. Am angeschlossenen Telefon #96*5* wählen (sonst greift TR-064 GetCallList-Polling).`,
      );
    }
  }

  console.log("");
}

main().catch((err: unknown) => {
  console.error("FRITZ!Box Diagnose fehlgeschlagen:", err);
  process.exit(1);
});
