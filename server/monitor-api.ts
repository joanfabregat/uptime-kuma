import { R } from "redbean-node";
import { DOWN, MAINTENANCE, PENDING, UP } from "../src/util";
import { ApiError } from "./api-operation";
import { UptimeKumaServer } from "./uptime-kuma-server";
// @ts-ignore JavaScript modules without types
import Database from "./database";
// @ts-ignore JavaScript modules without types
import Monitor from "./model/monitor";
// @ts-ignore JavaScript modules without types
import { UptimeCalculator } from "./uptime-calculator";

/** Status code -> name, so an agent does not need to know the numbers */
const STATUS_NAMES: Record<number, string> = {
    [DOWN]: "down",
    [UP]: "up",
    [PENDING]: "pending",
    [MAINTENANCE]: "maintenance",
};

/** The most heartbeats one request returns, the same as the dashboard's history */
export const MAX_HEARTBEATS = 100;

/** The longest heartbeat time range, in hours (30 days) */
export const MAX_HEARTBEAT_HOURS = 720;

/** Uptime periods, the same windows as the dashboard */
export const UPTIME_PERIODS = ["24h", "7d", "30d", "1y"] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

export type UptimePeriod = (typeof UPTIME_PERIODS)[number];

/**
 * Name of a heartbeat status code
 * @param status Status code
 * @returns Status name, or "unknown"
 */
export function statusName(status: number | null | undefined): string {
    return (status != null && STATUS_NAMES[Number(status)]) || "unknown";
}

/**
 * Show where a URL points without anything secret: no credentials, no query string, no fragment.
 * Tokens are often passed in the query string, so it is dropped as a whole.
 * @param url Monitor URL
 * @returns Safe URL, or null when there is none or it does not parse
 */
export function sanitizeUrl(url: string | null | undefined): string | null {
    if (!url) {
        return null;
    }

    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }

    // The monitor form fills in "https://" for types that do not use a URL
    if (!parsed.hostname) {
        return null;
    }

    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
}

/**
 * Load a monitor bean, or answer 404
 * @param monitorID Monitor id
 * @returns Monitor bean
 * @throws {ApiError} 404 when the monitor does not exist
 */
async function findMonitor(monitorID: number) {
    const monitor = await R.findOne("monitor", " id = ? ", [monitorID]);
    if (!monitor) {
        throw new ApiError(404, "Monitor not found");
    }
    return monitor;
}

/**
 * Latest heartbeat of a monitor, the one the dashboard shows as the current status
 * @param monitorID Monitor id
 * @returns Latest heartbeat, or null before the first check
 */
async function getLatestHeartbeat(monitorID: number) {
    const beat = await Monitor.getPreviousHeartbeat(monitorID);
    if (!beat) {
        return null;
    }

    return {
        status: Number(beat.status),
        statusName: statusName(beat.status),
        time: beat.time,
        msg: beat.msg ?? "",
        ping: beat.ping ?? null,
    };
}

/**
 * One monitor: the compact fields of the monitor list, plus its target, timing and current status.
 * Credentials, headers, bodies and other secrets are never included.
 * @param monitorID Monitor id
 * @returns Monitor details
 * @throws {ApiError} 404 when the monitor does not exist
 */
export async function getMonitorDetails(monitorID: number) {
    const bean = await findMonitor(monitorID);
    const server = UptimeKumaServer.getInstance();
    const compact = (await server.getMonitorJSONList(monitorID, true))[monitorID];

    return {
        ...compact,
        description: bean.description ?? null,
        target: {
            url: sanitizeUrl(bean.url),
            hostname: bean.hostname || null,
            port: bean.port ?? null,
        },
        retryInterval: bean.retryInterval ?? null,
        maxretries: bean.maxretries ?? null,
        timeout: bean.timeout ?? null,
        upsideDown: Boolean(bean.upsideDown),
        expiryNotification: Boolean(bean.expiryNotification),
        underMaintenance: await Monitor.isUnderMaintenance(monitorID),
        latestHeartbeat: await getLatestHeartbeat(monitorID),
    };
}

/**
 * Recent heartbeats of a monitor, newest first, bounded by count and optionally by time
 * @param monitorID Monitor id
 * @param options Filters
 * @param options.limit Most heartbeats to return, at most {@link MAX_HEARTBEATS}
 * @param options.hours Only heartbeats from the last N hours
 * @param options.important Only status changes
 * @returns Heartbeats, newest first
 * @throws {ApiError} 404 when the monitor does not exist
 */
export async function getMonitorHeartbeats(
    monitorID: number,
    options: { limit: number; hours?: number; important?: boolean }
) {
    await findMonitor(monitorID);

    const limit = Math.min(Math.max(Math.trunc(options.limit), 1), MAX_HEARTBEATS);
    const conditions = ["monitor_id = ?"];
    const params: unknown[] = [monitorID];

    if (options.hours) {
        conditions.push(`time > ${Database.sqlHourOffset()}`);
        params.push(-Math.min(options.hours, MAX_HEARTBEAT_HOURS));
    }

    if (options.important) {
        conditions.push("important = 1");
    }

    // Same columns as the dashboard's heartbeat history, without the stored response body
    const rows = await R.getAll(
        `
        SELECT status, msg, time, ping, important, duration, retries
        FROM heartbeat
        WHERE ${conditions.join(" AND ")}
        ORDER BY time DESC
        LIMIT ${limit}
    `,
        params
    );

    return rows.map((row) => ({
        status: Number(row.status),
        statusName: statusName(row.status),
        time: row.time,
        msg: row.msg ?? "",
        ping: row.ping ?? null,
        important: Boolean(row.important),
        duration: row.duration ?? null,
        retries: row.retries ?? 0,
    }));
}

/**
 * Uptime ratio and average response time of a monitor, from the same aggregates as the badges
 * @param monitorID Monitor id
 * @param period One of {@link UPTIME_PERIODS}
 * @returns Uptime between 0 and 1, and average response time in ms (null without data)
 * @throws {ApiError} 404 when the monitor does not exist
 */
export async function getMonitorUptime(monitorID: number, period: UptimePeriod) {
    await findMonitor(monitorID);

    const calculator = await UptimeCalculator.getUptimeCalculator(monitorID);
    await calculator.ensureHistoryLoaded();

    const getters: Record<UptimePeriod, () => { uptime: number; avgPing: number | null }> = {
        "24h": () => calculator.get24Hour(),
        "7d": () => calculator.get7Day(),
        "30d": () => calculator.get30Day(),
        "1y": () => calculator.get1Year(),
    };
    const data = getters[period]();

    return {
        period,
        uptime: data.uptime,
        avgResponseTime: data.avgPing ?? null,
    };
}

/** A certificate of the chain, as Node.js parsed it and Uptime Kuma stored it */
interface StoredCertificate {
    subject?: Record<string, unknown>;
    issuer?: Record<string, unknown>;
    valid_from?: string;
    valid_to?: string;
    validFor?: string[];
    serialNumber?: string;
    fingerprint256?: string;
    certType?: string;
    issuerCertificate?: StoredCertificate | null;
}

/**
 * Pick the readable fields of one certificate, with the days remaining as of now
 * @param cert Stored certificate
 * @returns Certificate summary
 */
function summarizeCertificate(cert: StoredCertificate) {
    const validTo = cert.valid_to ? new Date(cert.valid_to) : null;

    return {
        certType: cert.certType ?? null,
        subject: cert.subject ?? null,
        issuer: cert.issuer ?? null,
        validFrom: cert.valid_from ? new Date(cert.valid_from).toISOString() : null,
        validTo: validTo ? validTo.toISOString() : null,
        // Whole days left, rounded toward zero like the dashboard
        daysRemaining: validTo ? Math.trunc((validTo.getTime() - Date.now()) / DAY_MS) : null,
        validFor: cert.validFor ?? [],
        serialNumber: cert.serialNumber ?? null,
        fingerprint256: cert.fingerprint256 ?? null,
    };
}

/**
 * TLS certificate of a monitor, as recorded at its last HTTPS check
 * @param monitorID Monitor id
 * @returns Certificate validity and chain, or null when the monitor has none recorded
 * @throws {ApiError} 404 when the monitor does not exist
 */
export async function getMonitorCertificate(monitorID: number) {
    await findMonitor(monitorID);

    const tlsInfoBean = await R.findOne("monitor_tls_info", " monitor_id = ? ", [monitorID]);
    if (!tlsInfoBean?.info_json) {
        return null;
    }

    let tlsInfo;
    try {
        tlsInfo = JSON.parse(tlsInfoBean.info_json);
    } catch {
        return null;
    }

    if (!tlsInfo?.certInfo) {
        return null;
    }

    const chain = [];
    let link: StoredCertificate | null | undefined = tlsInfo.certInfo;
    // The stored chain ends at the root, the bound only guards against a malformed record
    while (link && chain.length < 10) {
        chain.push(summarizeCertificate(link));
        link = link.issuerCertificate;
    }

    return {
        valid: Boolean(tlsInfo.valid),
        hostnameMatchMonitorUrl: tlsInfo.hostnameMatchMonitorUrl ?? null,
        daysRemaining: chain[0].daysRemaining,
        chain,
    };
}
