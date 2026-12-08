import assert from 'node:assert/strict';
import test from 'node:test';
import { auditRoomLedger } from '../packages/server/src/services/ledgerAudit.ts';

const room = { accumulated_tea_money: 2.43 };
const players = [
  { user_id: 1, nickname: '甲', score: -12.34 },
  { user_id: 2, nickname: '房间茶水', score: 9.91 }
];
const transactions = [
  { from_user_id: 1, to_user_id: 2, amount: 10.01, tea_deducted: 0.1, is_undone: 0 },
  { from_user_id: 1, to_user_id: 0, amount: 2.33, tea_deducted: 2.33, is_undone: 0 },
  { from_user_id: 2, to_user_id: 3, amount: 1.25, tea_deducted: 0.32, is_undone: 1 }
];

test('玩家净积分和茶水按有效流水逐笔复算，忽略已撤销流水', () => {
  const audit = auditRoomLedger({ room, players, transactions });
  assert.equal(audit.mismatch_count, 0);
  assert.deepEqual(audit.rows.map(row => [row.user_id, row.expected]), [[1, -12.34], [2, 9.91], [0, 2.43]]);
});

test('显示记录值减复算值的差额，指出有流水但缺少记录的成员', () => {
  const audit = auditRoomLedger({
    room: { accumulated_tea_money: 1 },
    players: [{ ...players[0], score: -12.33 }],
    transactions
  });
  assert.equal(audit.mismatch_count, 3);
  const rows = Object.fromEntries(audit.rows.map(row => [row.user_id, row]));
  assert.equal(rows[0].difference, -1.43);
  assert.equal(rows[1].difference, 0.01);
  assert.equal(rows[2].recorded, null);
  assert.equal(rows[2].difference, null);
  assert.equal(rows[2].expected, 9.91);
});
