/** Cross-repo gRPC rows in a Spanner Omni registry. See helpers/grpc-push-check.ts. */
import { it } from 'vitest';
import { RegistryStore } from '../src/registry/registry-store';
import { describeOmni, omniRegistryCoords } from './helpers/omni-test-env';
import { checkGrpcPush } from './helpers/grpc-push-check';

describeOmni('cross-repo gRPC links (Omni)', () => {
  it('both ends meet under the shared symbol', async () => {
    const store = await RegistryStore.create(omniRegistryCoords(`cg-it-grpc-${process.pid % 10000}`));
    try {
      await checkGrpcPush(store);
    } finally {
      await store.dropDatabase().catch(() => undefined);
      await store.close().catch(() => undefined);
    }
  }, 180_000);
});
