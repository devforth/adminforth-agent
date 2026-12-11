import { describe, expect, it } from '@jest/globals';
import { emptyCheckpoint } from '@langchain/langgraph-checkpoint';
import { AdminForthCheckpointSaver } from '../persistence/checkpointStore.js';

function matches(row: any, filter: any): boolean {
  if (filter.operator === 'and') return filter.subFilters.every((f: any) => matches(row, f));
  if (filter.operator === 'eq') return row[filter.field] === filter.value;
  throw new Error(`unsupported operator ${filter.operator}`);
}

function fakeAdminforth() {
  const rows: any[] = [];
  const resource = {
    async create(row: any) {
      rows.push({ ...row });
    },
    async list(filter: any, limit?: number, _offset?: number, sort: any[] = []) {
      const out = rows.filter((row) => matches(row, filter));
      for (const { field, direction } of [...sort].reverse()) {
        out.sort((a, b) => (a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : 0) * (direction === 'desc' ? -1 : 1));
      }
      return limit ? out.slice(0, limit) : out;
    },
  };
  return { rows, adminforth: { resource: () => resource } };
}

const checkpointResource = {
  resourceId: 'checkpoints', idField: 'id', threadIdField: 'thread', checkpointNamespaceField: 'ns',
  checkpointIdField: 'cpid', parentCheckpointIdField: 'parent', rowKindField: 'kind', taskIdField: 'task',
  sequenceField: 'seq', createdAtField: 'created', checkpointPayloadField: 'checkpoint',
  metadataPayloadField: 'meta', writesPayloadField: 'writes', schemaVersionField: 'schema',
};

describe('AdminForthCheckpointSaver pending writes', () => {
  it('returns writes in (task path, task id, index) order and still reads rows without a task path', async () => {
    const { rows, adminforth } = fakeAdminforth();
    const saver = new AdminForthCheckpointSaver(adminforth, { checkpointResource } as any);
    const config = await saver.put(
      { configurable: { thread_id: 't1', checkpoint_ns: '' } },
      emptyCheckpoint(),
      { source: 'loop', step: 0, parents: {} } as any,
      {},
    );

    // Task ids sort opposite to their paths, and the later-written task has the earlier path
    await saver.putWrites(config, [['messages', 'A0'], ['__interrupt__', 'stop']], 'task-a', '~__pregel_pull, node_b');
    await saver.putWrites(config, [['messages', 'B0'], ['messages', 'B1']], 'task-b', '~__pregel_pull, node_a');
    // A row stored before the task path was kept: the payload is only [channel, value]
    rows.push({
      ...rows.find((row) => row.kind === 'writes'),
      id: 'legacy',
      task: 'task-z',
      seq: 0,
      writes: JSON.stringify(['messages', 'LEGACY']),
    });

    const tuple = await saver.getTuple({ configurable: { thread_id: 't1', checkpoint_ns: '' } });

    expect(tuple?.pendingWrites).toEqual([
      ['task-z', 'messages', 'LEGACY'],
      ['task-b', 'messages', 'B0'],
      ['task-b', 'messages', 'B1'],
      ['task-a', '__interrupt__', 'stop'],
      ['task-a', 'messages', 'A0'],
    ]);
  });
});
