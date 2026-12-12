const { sanitizeScore, formatTransactionsList } = require('../../utils/format');
const BILL_PAGE_SIZE = 30;

module.exports = (app) => ({
  _billView: function (tab, filterId, players, myId, stats) {
    if (tab === 'player' && !players.some(p => p.user_id === filterId)) {
      const first = players.find(p => p.user_id !== myId) || players[0];
      filterId = first ? first.user_id : 0;
    }
    const player = tab === 'player' && players.find(p => p.user_id === filterId);
    const totals = player && stats && stats.player_totals.find(p => p.user_id === filterId);
    return {
      filterPlayerId: filterId,
      filterPlayerSummary: player ? {
        count: 0, income: 0, expense: 0, net: 0, ...totals, nickname: player.nickname
      } : null,
      perspectiveUserId: tab === 'player' ? filterId : myId
    };
  },

  // 旧版服务端只支持全量快照；保留原始数据供本地分页，渲染层只接收当前列表。
  _legacyBillSnapshot: function (payload) {
    const sorted = [...(payload.transactions || [])].sort((a, b) => {
      const at = a.raw_created_at || a.created_at || '';
      const bt = b.raw_created_at || b.created_at || '';
      return at === bt ? b.id - a.id : (at < bt ? 1 : -1);
    });
    const rows = this._applyRemarksToTransactions(formatTransactionsList(sorted));
    const valid = rows.filter(t => t.is_undone !== 1);
    const playerTotals = (payload.players || []).map(p => {
      const related = valid.filter(t => t.from_user_id === p.user_id || t.to_user_id === p.user_id);
      const income = sanitizeScore(related.reduce((sum, t) => sum + (t.to_user_id === p.user_id ? t.amount - t.tea_deducted : 0), 0));
      const expense = sanitizeScore(related.reduce((sum, t) => sum + (t.from_user_id === p.user_id ? t.amount : 0), 0));
      return { user_id: p.user_id, count: related.length, income, expense, net: sanitizeScore(income - expense) };
    });
    return {
      version: payload.room.version, legacyRows: rows,
      stats: { total_count: rows.length, valid_count: valid.length, last_valid_at: valid[0]?.raw_created_at, player_totals: playerTotals }
    };
  },

  _billScope: function () {
    if (this.data.activeBillTab === 'personal') return this.data.myUserId;
    if (this.data.activeBillTab === 'player') return this.data.filterPlayerId;
    return 0;
  },

  _readBillPage: function (snapshot, scope, cursor) {
    if (snapshot.legacyRows) {
      const filtered = scope ? snapshot.legacyRows.filter(t => t.from_user_id === scope || t.to_user_id === scope) : snapshot.legacyRows;
      const start = Number(cursor) || 0;
      const end = start + BILL_PAGE_SIZE;
      return { rows: filtered.slice(start, end), cursor: end < filtered.length ? String(end) : null, version: snapshot.version };
    }
    if (!scope && !cursor) return snapshot.head;
    let url = `/api/room/transactions?room_id=${this.data.roomId}`;
    if (scope) url += `&user_id=${scope}`;
    if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
    return app.request({ url, silent: true }).then(res => ({
      rows: this._applyRemarksToTransactions(formatTransactionsList(res.transactions)), cursor: res.bill_page.next_cursor, version: res.version
    }));
  },

  // 连续新增时保留已经翻过的历史；撤销会改变后续的有效局号，必须重读可见页。
  _mergeBillHead: function (previous, snapshot, head) {
    if (!previous || previous.pages < 2 || previous.snapshot.legacyRows || snapshot.legacyRows) return null;
    const old = previous.snapshot;
    const added = snapshot.stats.total_count - old.stats.total_count;
    if (added < 0 || snapshot.stats.valid_count - old.stats.valid_count !== added ||
        snapshot.names !== old.names || !old.head.rows.length ||
        snapshot.head.rows.findIndex(t => t.id === old.head.rows[0].id) !== added) return null;
    const overlap = head.rows.findIndex(t => t.id === previous.rows[0]?.id);
    if (overlap < 0 || !head.rows.slice(overlap).every((t, i) => t.id === previous.rows[i]?.id)) return null;
    return { ...previous, snapshot, rows: head.rows.slice(0, overlap).concat(previous.rows) };
  },

  _loadBillWindow: async function () {
    const snapshot = this._billSnapshot;
    if (!snapshot || this._unloaded) return;
    const scope = this._billScope();
    const previous = this._billWindow?.scope === scope ? this._billWindow : null;
    const request = {};
    this._billRequest = request;
    this.setData({ billLoading: true, billLoadError: false });
    let window = previous?.snapshot.version === snapshot.version ? previous : null;
    try {
      while (!window || (window.pages < this._billPageTarget && window.cursor)) {
        const result = this._readBillPage(snapshot, scope, window?.cursor);
        const page = result && typeof result.then === 'function' ? await result : result;
        if (this._billRequest !== request) return;
        if (page.version !== snapshot.version) {
          await this.pollRoomData();
          if (this._billRequest !== request) return;
          throw new Error('房间账单已更新');
        }
        if (!window) {
          window = this._mergeBillHead(previous, snapshot, page) || {
            scope, snapshot, rows: page.rows, cursor: page.cursor, pages: 1
          };
        } else {
          window = { ...window, rows: window.rows.concat(page.rows), cursor: page.cursor, pages: window.pages + 1 };
        }
        this._billWindow = window;
        this.setData({ displayTransactions: window.rows, billHasMore: !!window.cursor });
      }
    } catch (err) {
      if (this._billRequest === request && !this.handleRoomAccessLost(err)) this.setData({ billLoadError: true });
    } finally {
      if (this._billRequest === request) {
        this._billRequest = null;
        this.setData({ billLoading: false });
      }
    }
  },

  onLoadMoreBills: function () {
    if (this.data.billLoading) return;
    if (!this._billSnapshot) {
      this.setData({ billLoading: true, billLoadError: false });
      return this.pollRoomData();
    }
    if (!this.data.billLoadError) {
      if (!this.data.billHasMore) return;
      this._billPageTarget = (this._billWindow?.pages || 1) + 1;
    }
    return this._loadBillWindow();
  },

  _selectBillView: function (tab, filterId) {
    const billView = this._billView(tab, filterId, this.data.players, this.data.myUserId, this._billSnapshot?.stats);
    if (this.data.activeBillTab === tab && this.data.filterPlayerId === billView.filterPlayerId) return;
    this._billWindow = null;
    this._billPageTarget = 1;
    this.setData({ activeBillTab: tab, ...billView, displayTransactions: [], billHasMore: false, billLoadError: false });
    return this._loadBillWindow();
  },

  switchBillTab: function (e) {
    return this._selectBillView(e.currentTarget.dataset.tab, this.data.filterPlayerId);
  },

  onSelectFilterPlayer: function (e) {
    const id = Number(e.currentTarget.dataset.id);
    if (id) return this._selectBillView('player', id);
  }
});
