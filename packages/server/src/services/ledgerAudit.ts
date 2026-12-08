import type { RoomFullState } from './room';

/** 按记账时实际扣除的茶水复算，不依赖房间当前的茶水规则或代收人。 */
export function auditRoomLedger({ room, players, transactions }: RoomFullState) {
  const accounts = new Map<number, { nickname: string; recorded: number | null; expectedCents: number }>();
  for (const player of players) {
    accounts.set(player.user_id, { nickname: player.nickname, recorded: player.score, expectedCents: 0 });
  }
  accounts.set(0, { nickname: '房间茶水', recorded: room.accumulated_tea_money, expectedCents: 0 });

  function addCents(userId: number, cents: number, nickname?: string) {
    let account = accounts.get(userId);
    if (!account) {
      // 有效流水仍引用已缺失的成员记录时，保留该项以便排查历史数据。
      account = { nickname: nickname || `玩家 #${userId}`, recorded: null, expectedCents: 0 };
      accounts.set(userId, account);
    }
    account.expectedCents += cents;
  }

  for (const tx of transactions) {
    if (tx.is_undone !== 0) continue;
    const amountCents = Math.round(tx.amount * 100);
    const teaCents = tx.to_user_id === 0 ? amountCents : Math.round(tx.tea_deducted * 100);
    addCents(tx.from_user_id, -amountCents, tx.from_nickname);
    if (tx.to_user_id !== 0) {
      addCents(tx.to_user_id, amountCents - teaCents, tx.to_nickname);
    }
    addCents(0, teaCents);
  }

  const rows = Array.from(accounts, ([user_id, { nickname, recorded, expectedCents }]) => ({
    user_id,
    nickname,
    recorded,
    expected: expectedCents / 100,
    difference: recorded === null ? null : (Math.round(recorded * 100) - expectedCents) / 100
  }));
  return { mismatch_count: rows.filter((row) => row.difference !== 0).length, rows };
}
