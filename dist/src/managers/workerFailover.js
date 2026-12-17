import { randomUUID } from 'node:crypto';
import { logger } from '../utils.js';
const FAILOVER_BATCH_SIZE = 5;
const FAILOVER_INTERVAL_MS = 150;
const HANDBACK_BATCH_SIZE = 5;
const HANDBACK_INTERVAL_MS = 500;
function getMigrationPriority(state, preferIdle) {
    const hasTrack = Boolean(state.track);
    const isPlaying = hasTrack && !state.isPaused;
    if (preferIdle) {
        if (!hasTrack)
            return 0;
        if (state.isPaused)
            return 1;
        return 2;
    }
    if (isPlaying)
        return 0;
    if (hasTrack)
        return 1;
    return 2;
}
function withAdjustedPosition(state) {
    if (!state.track || state.isPaused || !state.capturedAt) {
        return { ...state };
    }
    const elapsed = Math.max(0, Date.now() - state.capturedAt);
    return {
        ...state,
        position: Math.max(0, (state.position ?? 0) + elapsed),
        capturedAt: Date.now()
    };
}
/**
 * Coordinates paced player failover when a playback worker crashes and
 * gradual PREPARE -> ACK -> COMMIT handback when a worker respawns.
 */
export class WorkerFailoverCoordinator {
    records = new Map();
    failoverTimers = new Set();
    failoverPlayers = new Set();
    handbackTimers = new Map();
    handbackTargets = new Set();
    handbackPlayers = new Set();
    hooks;
    destroyed = false;
    constructor(hooks) {
        this.hooks = hooks;
    }
    updateState(workerId, state) {
        if (this.destroyed || !state.sessionId || !state.guildId)
            return;
        const playerKey = `${state.sessionId}:${state.guildId}`;
        const existing = this.records.get(playerKey);
        if (existing?.workerId === workerId) {
            existing.state = state;
            return;
        }
        this.records.set(playerKey, { playerKey, workerId, displaced: false, state });
    }
    removeState(playerKey) {
        this.records.delete(playerKey);
    }
    scheduleFailover(deadWorkerId, affectedGuilds) {
        if (this.destroyed || affectedGuilds.length === 0)
            return;
        const liveWorkers = this.hooks
            .getLiveWorkerIds()
            .filter((id) => id !== deadWorkerId);
        if (liveWorkers.length === 0) {
            for (const key of affectedGuilds)
                this.records.delete(key);
            this.hooks.onUnrecoverablePlayers(deadWorkerId, affectedGuilds);
            return;
        }
        const recoverable = [];
        const unrecoverable = [];
        for (const playerKey of affectedGuilds) {
            const record = this.records.get(playerKey);
            if (record && (record.state.track || record.state.voice)) {
                recoverable.push(record);
            }
            else {
                this.records.delete(playerKey);
                unrecoverable.push(playerKey);
            }
        }
        if (unrecoverable.length > 0) {
            this.hooks.onUnrecoverablePlayers(deadWorkerId, unrecoverable);
        }
        if (recoverable.length === 0)
            return;
        recoverable.sort((a, b) => getMigrationPriority(a.state, false) -
            getMigrationPriority(b.state, false));
        logger('info', 'Cluster', `Starting paced failover of ${recoverable.length} player(s) from worker ${deadWorkerId}`);
        this._runFailoverBatches(deadWorkerId, recoverable, 0);
    }
    _runFailoverBatches(deadWorkerId, queue, offset) {
        if (this.destroyed || offset >= queue.length)
            return;
        const batch = queue.slice(offset, offset + FAILOVER_BATCH_SIZE);
        void Promise.all(batch.map(async (record) => {
            const isCurrent = () => {
                const owner = this.hooks.getAssignedWorkerId?.(record.playerKey);
                return !this.destroyed &&
                    this.records.get(record.playerKey) === record &&
                    (owner === undefined || owner === deadWorkerId);
            };
            if (record.workerId !== deadWorkerId || !isCurrent() ||
                this.failoverPlayers.has(record.playerKey))
                return;
            const targetId = this.hooks.getBestTargetWorkerId(deadWorkerId);
            if (targetId === null) {
                this.records.delete(record.playerKey);
                this.hooks.onUnrecoverablePlayers(deadWorkerId, [record.playerKey]);
                return;
            }
            const snapshot = withAdjustedPosition(record.state);
            const restorationId = randomUUID();
            this.failoverPlayers.add(record.playerKey);
            const rollback = async () => {
                try {
                    await this.hooks.executeOnWorker(targetId, 'destroyPlayer', {
                        sessionId: snapshot.sessionId,
                        guildId: snapshot.guildId,
                        silent: true,
                        restorationId
                    });
                }
                catch (error) {
                    logger('warn', 'Cluster', 'Failed to discard provisional restoration', error);
                }
            };
            try {
                const res = await this.hooks.executeOnWorker(targetId, 'restorePlayer', { snapshot, restorationId });
                if (!isCurrent()) {
                    await rollback();
                    return;
                }
                if (!res?.restored) {
                    throw new Error('restorePlayer returned restored=false');
                }
                this.hooks.assignGuild(record.playerKey, targetId);
                this.records.set(record.playerKey, {
                    playerKey: record.playerKey,
                    workerId: targetId,
                    displaced: true,
                    state: snapshot
                });
            }
            catch (err) {
                await rollback();
                if (!isCurrent())
                    return;
                logger('warn', 'Cluster', `Failover failed for ${record.playerKey} -> worker ${targetId}: ${err instanceof Error ? err.message : String(err)}`);
                this.records.delete(record.playerKey);
                this.hooks.onUnrecoverablePlayers(deadWorkerId, [record.playerKey]);
            }
            finally {
                this.failoverPlayers.delete(record.playerKey);
            }
        })).finally(() => {
            if (this.destroyed || offset + FAILOVER_BATCH_SIZE >= queue.length)
                return;
            const timer = setTimeout(() => {
                this.failoverTimers.delete(timer);
                this._runFailoverBatches(deadWorkerId, queue, offset + FAILOVER_BATCH_SIZE);
            }, FAILOVER_INTERVAL_MS);
            timer.unref?.();
            this.failoverTimers.add(timer);
        });
    }
    scheduleGradualHandback(targetWorkerId) {
        if (this.destroyed || this.handbackTargets.has(targetWorkerId))
            return;
        const displaced = Array.from(this.records.values()).filter((record) => record.displaced && record.workerId !== targetWorkerId);
        if (displaced.length === 0)
            return;
        displaced.sort((a, b) => getMigrationPriority(a.state, true) -
            getMigrationPriority(b.state, true));
        logger('info', 'Cluster', `Scheduling gradual handback of ${displaced.length} displaced player(s) to worker ${targetWorkerId}`);
        this.handbackTargets.add(targetWorkerId);
        this._runHandbackBatch(targetWorkerId, displaced, 0);
    }
    _runHandbackBatch(targetWorkerId, queue, offset) {
        if (this.destroyed || offset >= queue.length) {
            this.handbackTimers.delete(targetWorkerId);
            this.handbackTargets.delete(targetWorkerId);
            return;
        }
        if (!this.hooks.isWorkerHealthyForHandback(targetWorkerId)) {
            logger('debug', 'Cluster', `Pausing gradual handback to worker ${targetWorkerId}: worker busy or unavailable`);
            this.handbackTimers.delete(targetWorkerId);
            this.handbackTargets.delete(targetWorkerId);
            return;
        }
        const batch = queue.slice(offset, offset + HANDBACK_BATCH_SIZE);
        void Promise.all(batch.map(async (record) => {
            const current = this.records.get(record.playerKey);
            if (!current || !current.displaced || current.workerId === targetWorkerId ||
                this.handbackPlayers.has(record.playerKey))
                return;
            const donorWorkerId = current.workerId;
            const { sessionId, guildId } = current.state;
            this.handbackPlayers.add(record.playerKey);
            const restorationId = randomUUID();
            const isCurrent = () => !this.destroyed &&
                this.records.get(record.playerKey) === current &&
                current.displaced &&
                (!this.hooks.getAssignedWorkerId ||
                    this.hooks.getAssignedWorkerId(record.playerKey) === donorWorkerId) &&
                this.hooks.isWorkerHealthyForHandback(targetWorkerId);
            let restorationRequested = false;
            let committed = false;
            const rollback = async () => {
                try {
                    await this.hooks.executeOnWorker(targetWorkerId, 'destroyPlayer', {
                        sessionId,
                        guildId,
                        silent: true,
                        restorationId
                    });
                }
                catch (error) {
                    logger('warn', 'Cluster', 'Failed to discard provisional handback', error);
                }
            };
            try {
                const liveRes = await this.hooks.executeOnWorker(donorWorkerId, 'getPlayerHandoffState', { sessionId, guildId });
                if (!isCurrent() || !liveRes?.found || !liveRes.snapshot || !liveRes.instanceId)
                    return;
                restorationRequested = true;
                const restoreRes = await this.hooks.executeOnWorker(targetWorkerId, 'restorePlayer', {
                    snapshot: liveRes.snapshot,
                    restorationId
                });
                if (!isCurrent() || !restoreRes?.restored)
                    return;
                this.hooks.unassignGuild(current.playerKey);
                this.hooks.assignGuild(current.playerKey, targetWorkerId);
                this.records.set(current.playerKey, {
                    playerKey: current.playerKey,
                    workerId: targetWorkerId,
                    displaced: false,
                    state: liveRes.snapshot
                });
                committed = true;
                await this.hooks.executeOnWorker(donorWorkerId, 'destroyPlayer', {
                    sessionId,
                    guildId,
                    silent: true,
                    instanceId: liveRes.instanceId
                });
            }
            catch (err) {
                logger('warn', 'Cluster', `Handback skipped for ${current.playerKey} (${donorWorkerId} -> ${targetWorkerId}): ${err instanceof Error ? err.message : String(err)}`);
            }
            finally {
                if (restorationRequested && !committed)
                    await rollback();
                this.handbackPlayers.delete(record.playerKey);
            }
        })).finally(() => {
            if (this.destroyed || offset + HANDBACK_BATCH_SIZE >= queue.length) {
                this.handbackTimers.delete(targetWorkerId);
                this.handbackTargets.delete(targetWorkerId);
                return;
            }
            const timer = setTimeout(() => {
                this.handbackTimers.delete(targetWorkerId);
                this._runHandbackBatch(targetWorkerId, queue, offset + HANDBACK_BATCH_SIZE);
            }, HANDBACK_INTERVAL_MS);
            timer.unref?.();
            this.handbackTimers.set(targetWorkerId, timer);
        });
    }
    destroy() {
        this.destroyed = true;
        for (const timer of this.failoverTimers)
            clearTimeout(timer);
        this.failoverTimers.clear();
        this.failoverPlayers.clear();
        for (const timer of this.handbackTimers.values())
            clearTimeout(timer);
        this.handbackTimers.clear();
        this.handbackTargets.clear();
        this.handbackPlayers.clear();
        this.records.clear();
    }
}
