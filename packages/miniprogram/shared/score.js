// 微信小程序只能打包项目根目录内的代码。后台和 Worker 直接引用本模块，保持计算规则一致。
export function toCents(value) {
  const num = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(num) ? Math.round((num + Number.EPSILON) * 100) : 0;
}

export function roundScore(value) {
  return toCents(value) / 100;
}

export function rankPlayers(players) {
  return [...players].sort((a, b) => b.score - a.score || (a.user_id ?? a.id) - (b.user_id ?? b.id));
}

// 与 ledger.ts 的 SQL 规则一致，比例以 0.01% 为单位。
export function calculateScorePreview(score, room, deductTea) {
  const amount = Math.max(0, toCents(score));
  const remaining = toCents(room.total_tea_money) - toCents(room.accumulated_tea_money);
  const rule = deductTea ? toCents(room.tea_money_per_tx) : 0;
  const requested = room.tea_mode === 1 ? Math.round(amount * rule / 10000) : rule;
  const tea = Math.max(0, Math.min(requested, remaining, amount));
  return { previewTeaDeducted: tea / 100, previewActualReceive: (amount - tea) / 100 };
}

/**
 * 按净分从大到小匹配，用 0.01 分为单位结算。
 */
export function calculateSettleSchemes(players, accumulatedTeaMoney, selectedTeaRecipientId) {
  const teaMoneyInt = toCents(accumulatedTeaMoney);

  const debtors = [];
  const creditors = [];

  (players || []).forEach((p) => {
    let scoreInt = toCents(p.score);

    if (selectedTeaRecipientId !== null && selectedTeaRecipientId !== undefined && p.user_id === selectedTeaRecipientId) {
      scoreInt += teaMoneyInt;
    }

    if (scoreInt < 0) {
      debtors.push({ userId: p.user_id, name: p.nickname, amount: -scoreInt });
    } else if (scoreInt > 0) {
      creditors.push({ userId: p.user_id, name: p.nickname, amount: scoreInt });
    }
  });

  // 未指定茶水代收人时，引入虚拟“茶水金库”债权人配平账目
  if ((selectedTeaRecipientId === null || selectedTeaRecipientId === undefined) && teaMoneyInt > 0) {
    creditors.push({ isTeaVault: true, amount: teaMoneyInt });
  }

  // 各端玩家展示顺序不同。同分按用户 ID 排，茶水金库排在同分玩家之后。
  const byAmountThenId = (a, b) => b.amount - a.amount || (a.userId ?? Infinity) - (b.userId ?? Infinity);
  debtors.sort(byAmountThenId);
  creditors.sort(byAmountThenId);

  const paths = [];
  let dIdx = 0;
  let cIdx = 0;

  while (dIdx < debtors.length && cIdx < creditors.length) {
    const debtor = debtors[dIdx];
    const creditor = creditors[cIdx];

    const amount = Math.min(debtor.amount, creditor.amount);
    if (!creditor.isTeaVault) {
      paths.push({
        from: debtor.name,
        to: creditor.name,
        amount: amount / 100
      });
    }

    debtor.amount -= amount;
    creditor.amount -= amount;

    if (debtor.amount <= 0) dIdx++;
    if (creditor.amount <= 0) cIdx++;
  }

  return paths;
}
