const { sanitizeScore } = require('./format');

/**
 * 计算极简对账结算方案（最小次数贪心匹配，内部放大 100 倍整数计算规避浮点精度问题）
 */
function calculateSettleSchemes(players, accumulatedTeaMoney, selectedTeaRecipientId) {
  const teaMoney = parseFloat(accumulatedTeaMoney) || 0;
  const teaMoneyInt = Math.round(teaMoney * 100);

  const debtors = [];
  const creditors = [];

  (players || []).forEach((p) => {
    const score = sanitizeScore(p.score);
    let scoreInt = Math.round(score * 100);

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

    if (debtor.amount <= 0) {
      dIdx++;
      continue;
    }
    if (creditor.amount <= 0) {
      cIdx++;
      continue;
    }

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

module.exports = {
  calculateSettleSchemes
};
