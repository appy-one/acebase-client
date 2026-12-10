import { AceBaseClient } from '../../dist/types';
import { settings } from './settings.js';

type Transport = 'websocket' | 'http';

function assert(condition: any, message: string): asserts condition {
    if (!condition) {
        throw new Error(`Transaction test failed: ${message}`);
    }
}

async function runTransactionTests(transport: Transport, modules: 'ESM'|'CommonJS', Client: typeof AceBaseClient) {
    const dbname = `test-${modules}`;
    const realtime = transport === 'websocket';
    const client = new Client({ dbname, host: 'localhost', port: settings.port, https: false, network: { realtime } });
    await client.ready();
    await client.auth.signIn(settings.user, settings.password);

    const label = `[${transport}]`;
    const ref = client.ref(`transactions/${transport}`);

    // Make sure the right transport is used
    if (realtime) {
        assert(client.connected, `${label} client should be connected through websocket`);
    }

    try {
        // Start with a clean slate
        await ref.set({ counter: 0, text: 'initial' });

        // 1. Basic transaction: increment a counter
        await ref.child('counter').transaction(snap => {
            assert(snap.val() === 0, `${label} expected current counter value 0, got ${snap.val()}`);
            return snap.val() + 1;
        });
        let snap = await ref.child('counter').get();
        assert(snap.val() === 1, `${label} expected counter to be 1 after transaction, got ${snap.val()}`);
        console.log(`${label} basic transaction succeeded`);

        // 2. Async callback
        await ref.child('text').transaction(async snap => {
            await new Promise(resolve => setTimeout(resolve, 100));
            return `${snap.val()} + async`;
        });
        snap = await ref.child('text').get();
        assert(snap.val() === 'initial + async', `${label} expected text "initial + async", got "${snap.val()}"`);
        console.log(`${label} async transaction succeeded`);

        // 3. Transaction on an object node
        await ref.transaction(snap => {
            const val = snap.val();
            assert(val?.counter === 1, `${label} expected object with counter 1`);
            val.counter = 10;
            val.added = true;
            return val;
        });
        snap = await ref.get();
        assert(snap.val().counter === 10 && snap.val().added === true, `${label} object transaction did not update values: ${JSON.stringify(snap.val())}`);
        console.log(`${label} object transaction succeeded`);

        // 4. Transaction on a non-existing node: current value must be null
        await ref.child('new').transaction(snap => {
            assert(!snap.exists() && snap.val() === null, `${label} expected null value for non-existing node, got ${JSON.stringify(snap.val())}`);
            return 'created';
        });
        snap = await ref.child('new').get();
        assert(snap.val() === 'created', `${label} expected new node to be created, got ${snap.val()}`);
        console.log(`${label} transaction on new node succeeded`);

        // 5. Returning undefined cancels the transaction
        await ref.child('counter').transaction(() => {
            return undefined;
        });
        snap = await ref.child('counter').get();
        assert(snap.val() === 10, `${label} expected counter to remain 10 after canceled transaction, got ${snap.val()}`);
        console.log(`${label} canceled transaction succeeded`);

        // 6. Returning null removes the node
        await ref.child('new').transaction(() => null);
        snap = await ref.child('new').get();
        assert(!snap.exists(), `${label} expected node to be removed after returning null`);
        console.log(`${label} removing transaction succeeded`);

        // 7. Throwing in the callback cancels the transaction and rejects
        let threw = false;
        try {
            await ref.child('counter').transaction(() => {
                throw new Error('cancel me');
            });
        }
        catch (err: any) {
            threw = err.message === 'cancel me';
        }
        assert(threw, `${label} expected transaction to reject with error thrown in callback`);
        snap = await ref.child('counter').get();
        assert(snap.val() === 10, `${label} expected counter to remain 10 after throwing callback, got ${snap.val()}`);
        console.log(`${label} throwing transaction succeeded`);

        // 8. Concurrent transactions must be executed atomically
        await ref.child('counter').set(0);
        const count = 10;
        await Promise.all(
            Array.from({ length: count }).map(() =>
                ref.child('counter').transaction(snap => snap.val() + 1)
            )
        );
        snap = await ref.child('counter').get();
        assert(snap.val() === count, `${label} expected counter to be ${count} after concurrent transactions, got ${snap.val()}`);
        console.log(`${label} concurrent transactions succeeded`);

        // 9. Concurrent transactions from 2 different clients
        const client2 = new Client({ dbname, host: 'localhost', port: settings.port, https: false, network: { realtime } });
        await client2.ready();
        await client2.auth.signIn(settings.user, settings.password);
        try {
            await ref.child('counter').set(0);
            const ref2 = client2.ref(ref.child('counter').path);
            await Promise.all(
                Array.from({ length: count }).map((_, i) =>
                    (i % 2 === 0 ? ref.child('counter') : ref2).transaction(snap => snap.val() + 1)
                )
            );
            snap = await ref.child('counter').get();
            assert(snap.val() === count, `${label} expected counter to be ${count} after concurrent multi-client transactions, got ${snap.val()}`);
            console.log(`${label} concurrent multi-client transactions succeeded`);
        }
        finally {
            client2.disconnect();
        }

        // 10. Transaction updates are seen by value event subscribers
        if (realtime) {
            await ref.child('counter').set(0);
            const received = new Promise<number | null>((resolve, reject) => {
                const timeout = setTimeout(() => reject(new Error(`${label} did not receive value event for transaction`)), 5000);
                const sub = ref.child('counter').on('value', { newOnly: true }).subscribe(snap => {
                    clearTimeout(timeout);
                    sub.stop();
                    resolve(snap.val());
                });
            });
            await new Promise(resolve => setTimeout(resolve, 200)); // Allow subscription to activate on the server
            await ref.child('counter').transaction(snap => snap.val() + 5);
            const val = await received;
            assert(val === 5, `${label} expected value event with 5, got ${val}`);
            console.log(`${label} transaction event notification succeeded`);
        }

        console.log(`${label} transaction tests succeeded`);
    }
    finally {
        await ref.remove().catch(() => { /* ignore */ });
        client.disconnect();
    }
}

export async function transactionTest(modules: 'ESM'|'CommonJS', Client: typeof AceBaseClient) {
    await runTransactionTests('websocket', modules, Client);
    await runTransactionTests('http', modules, Client);
}
