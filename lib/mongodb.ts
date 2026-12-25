import mongoose, { Mongoose } from 'mongoose';
import { ensureQueryIndexes, shouldApplyIndexesOnStartup } from './db-indexes';
import { logError, logEvent, withSpan } from './observability/telemetry';

const MONGO_URI = process.env.MONGO_URI;
const DATABASE_NAME = "store_db";

interface MongooseCache {
    conn: Mongoose | null;
    promise: Promise<Mongoose> | null;
}

declare global {
    var mongooseCache: MongooseCache | undefined;
    var __flowpilotIndexPromise: Promise<void> | undefined;
}

let cached: MongooseCache;

if (process.env.NODE_ENV === 'development') {
    if (!global.mongooseCache) {
        global.mongooseCache = { conn: null, promise: null };
    }
    cached = global.mongooseCache;
} else {
    cached = { conn: null, promise: null };
}

async function dbConnect(): Promise<Mongoose> {
    if (!MONGO_URI) {
        throw new Error('Please define the MONGO_URI environment variable inside .env / .env.local');
    }
    if (cached.conn) return cached.conn;

    if (!cached.promise) {
        const opts = {
            bufferCommands: false,
            dbName: DATABASE_NAME,
        };

        cached.promise = withSpan('mongo.connect', { source: 'startup' }, async () => {
            const mongooseInstance = await mongoose.connect(MONGO_URI, opts);
            logEvent('info', 'mongo.connected');

            const db = mongooseInstance.connection.db!;
            // Index DDL is deployment-owned (scripts/apply-indexes.ts with
            // admin credentials). The runtime only applies it when explicitly
            // opted in for local development; readiness verifies presence.
            if (!global.__flowpilotIndexPromise) {
                global.__flowpilotIndexPromise = shouldApplyIndexesOnStartup()
                    ? withSpan('mongo.indexes', { source: 'startup' }, () => ensureQueryIndexes(db))
                        .catch((error) => {
                            global.__flowpilotIndexPromise = undefined;
                            throw error;
                        })
                    : Promise.resolve().then(() => {
                        logEvent('info', 'mongo.indexes.skipped', { source: 'startup' });
                    });
            }
            await global.__flowpilotIndexPromise;

            return mongooseInstance;
        }).catch(error => {
            logError('mongo.connect.failed', error);
            cached.promise = null;
            throw error;
        });
    }

    cached.conn = await cached.promise;
    return cached.conn;
}

export { dbConnect };
export default dbConnect;
