/**
 * 自动交易引擎 (Auto Trader)
 * 基于 AI MARKET INSIGHTS 信号 + 止盈止损规则
 * 每分钟巡检执行
 */
const axios = require('axios');
const iconv = require('iconv-lite');
const aiInsight = require('./ai-insight');

// 信号评级 → 交易动作映射
const SIGNAL_ACTIONS = {
  '强烈关注': { action: 'BUY',  condition: config => config.buy_on_strong },
  '积极看多': { action: 'BUY',  condition: config => config.buy_on_positive },
  '中性观望': { action: 'SELL', condition: config => config.sell_on_neutral },
  '谨慎看空': { action: 'SELL', condition: config => config.sell_on_cautious },
  '风险警示': { action: 'SELL', condition: config => config.sell_on_warning },
};

class AutoTrader {
  constructor(pool) {
    this.pool = pool;
    this.running = false;
    this.lastTradeTimes = {}; // key: "userId:symbol" → timestamp
  }

  /**
   * 判断当前是否在交易时间段
   * A股/港股：周一至周五 9:30-16:00
   */
  isMarketOpen() {
    const now = new Date();
    const day = now.getDay(); // 0=周日, 6=周六
    if (day === 0 || day === 6) return false;
    const h = now.getHours();
    const m = now.getMinutes();
    const t = h * 100 + m;
    return t >= 930 && t < 1600;
  }

  /**
   * 执行一次巡检 (对每个启用了自动交易的用户)
   */
  async runCycle() {
    if (this.running) return;
    if (!this.isMarketOpen()) return;
    this.running = true;
    try {
      const configs = await this.getEnabledConfigs();
      for (const cfg of configs) {
        await this.processUser(cfg);
      }
    } catch (e) {
      console.error('[AutoTrader Error]', e.message);
    } finally {
      this.running = false;
    }
  }

  /**
   * 获取所有启用了自动交易的用户配置
   */
  async getEnabledConfigs() {
    const [rows] = await this.pool.query(
      'SELECT c.*, u.balance FROM auto_trade_config c JOIN users u ON u.id = c.user_id WHERE c.enabled = 1 AND u.is_approved = 1'
    );
    return rows;
  }

  /**
   * 处理单个用户的自动交易
   */
  async processUser(cfg) {
    const userId = cfg.user_id;
    console.log(`[AutoTrader] 巡检用户 #${userId}...`);

    // 1. 获取该用户当前持仓
    const positions = await this.getPositions(userId);
    
    // 2. 获取 watchlist 行情 + AI 信号
    const insights = await this.getAISignals();
    if (!insights || insights.length === 0) return;

    // 3. 持仓标的止盈止损检查
    for (const pos of positions) {
      await this.checkStopProfit(userId, pos, cfg, insights);
    }

    // 4. AI 信号检查 (买入/卖出)
    for (const insight of insights) {
      await this.processSignal(userId, insight, cfg, positions);
    }
  }

  /**
   * 获取用户当前净持仓
   */
  async getPositions(userId) {
    const [rows] = await this.pool.query(`
      SELECT symbol, stock_name, 
             SUM(qty) as qty,
             AVG(CASE WHEN action_type='BUY' AND qty > 0 THEN price ELSE NULL END) as avg_cost,
             SUM(CASE WHEN action_type='BUY' AND qty > 0 THEN qty * price ELSE 0 END) as total_cost
      FROM trade_logs 
      WHERE user_id = ? 
      GROUP BY symbol 
      HAVING qty > 0
    `, [userId]);
    
    // 获取实时价格
    if (rows.length === 0) return [];
    const prices = await this.fetchPrices(rows.map(r => r.symbol));
    
    return rows.map(r => ({
      ...r,
      currentPrice: prices[r.symbol] || 0,
      marketValue: (prices[r.symbol] || 0) * parseInt(r.qty),
      avgCost: parseFloat(r.avg_cost) || 0,
    }));
  }

  /**
   * 获取AI信号(直接从腾讯行情实时解析，不经过AI Insight路由)
   */
  async getAISignals() {
    try {
      const [stocks] = await this.pool.query('SELECT * FROM industry_watch');
      if (!stocks.length) return [];
      
      const symbols = stocks.map(s => s.symbol);
      const query = symbols.map(s => {
        const c = s.toString().trim();
        if (c.length === 5) return `r_hk${c}`;
        if (c.startsWith('60') || c.startsWith('68')) return `sh${c}`;
        return `sz${c}`;
      }).join(',');

      const res = await axios.get(`http://qt.gtimg.cn/q=${query}&_=${Date.now()}`, { 
        responseType: 'arraybuffer', timeout: 5000 
      });
      const rawData = iconv.decode(res.data, 'gbk');
      return await aiInsight.processWatchlist(stocks, rawData);
    } catch (e) {
      console.error('[AutoTrader] AI信号获取失败:', e.message);
      return [];
    }
  }

  /**
   * 检查止盈止损
   */
  async checkStopProfit(userId, pos, cfg, insights) {
    if (pos.qty <= 0 || !pos.currentPrice || !pos.avgCost) return;
    
    const pct = (pos.currentPrice - pos.avgCost) / pos.avgCost * 100;
    const symbol = pos.symbol;
    
    // 检查是否已经处理过止盈/止损
    if (!this.checkInterval(userId, symbol, cfg.min_interval_min)) return;
    
    // 止盈
    if (pct >= parseFloat(cfg.take_profit_pct)) {
      console.log(`[AutoTrader] 🎯 止盈触发: ${pos.stock_name}(${pct.toFixed(2)}%)`);
      await this.executeTrade(userId, {
        symbol: pos.symbol,
        stock_name: pos.stock_name,
        action: 'SELL',
        price: pos.currentPrice,
        qty: pos.qty,
        reason: `止盈(${pct.toFixed(2)}%)`,
        ai_score: null,
        ai_rating: '止盈触发'
      });
      return;
    }
    
    // 止损
    if (pct <= -Math.abs(parseFloat(cfg.stop_loss_pct))) {
      console.log(`[AutoTrader] 🛑 止损触发: ${pos.stock_name}(${pct.toFixed(2)}%)`);
      await this.executeTrade(userId, {
        symbol: pos.symbol,
        stock_name: pos.stock_name,
        action: 'SELL',
        price: pos.currentPrice,
        qty: pos.qty,
        reason: `止损(${pct.toFixed(2)}%)`,
        ai_score: null,
        ai_rating: '止损触发'
      });
      return;
    }
  }

  /**
   * 处理AI信号
   */
  async processSignal(userId, insight, cfg, positions) {
    if (!insight.price || insight.price === 'N/A') return;
    if (!insight.signal || !insight.signal.rating) return;

    const rating = insight.signal.rating;
    const signalDef = SIGNAL_ACTIONS[rating];
    if (!signalDef) return;

    // 检查该评级的交易开关是否开启
    if (!signalDef.condition(cfg)) return;

    // 获取当前价格
    const price = typeof insight.price === 'string' 
      ? parseFloat(insight.price.replace('¥', '')) 
      : insight.price;

    if (!price || price <= 0) return;

    if (signalDef.action === 'BUY') {
      await this.handleBuySignal(userId, insight, price, cfg, positions);
    } else {
      await this.handleSellSignal(userId, insight, price, cfg, positions);
    }
  }

  /**
   * 处理买入信号
   */
  async handleBuySignal(userId, insight, price, cfg, positions) {
    const symbol = insight.symbol.toString();
    const stockName = insight.name;

    // 检查间隔限制
    if (!this.checkInterval(userId, symbol, cfg.min_interval_min)) return;

    // 检查是否已有持仓
    const existing = positions.find(p => p.symbol === symbol);
    if (existing && existing.qty > 0) {
      // 已有持仓 — 可以加仓但不超过最大持仓限制
      if (cfg.max_position_qty > 0 && existing.qty >= cfg.max_position_qty) {
        console.log(`[AutoTrader] ⏭ 已达最大持仓量(${cfg.max_position_qty}), 跳过买入 ${symbol}`);
        return;
      }
    }

    // 检查资金 + 仓位上限
    const [uRow] = await this.pool.query('SELECT balance FROM users WHERE id = ?', [userId]);
    const balance = parseFloat(uRow[0].balance || 0);

    // 计算单只仓位上限
    const [totalAssetRow] = await this.pool.query(`
      SELECT (u.balance + COALESCE(SUM(CASE WHEN t.action_type='BUY' THEN t.qty ELSE -t.qty END) * ?, 0)) as total
      FROM users u
      LEFT JOIN trade_logs t ON t.symbol = ? AND t.user_id = ? AND t.user_id = u.id
      WHERE u.id = ?
    `, [price, symbol, userId, userId]);

    // 简单资金检查：每次买入金额不超过余额的30%
    const buyAmount = Math.min(
      parseFloat(cfg.buy_per_order),
      balance * 0.3
    );
    
    if (buyAmount < price) {
      console.log(`[AutoTrader] ⏭ 资金不足(${balance}), 跳过买入 ${symbol}`);
      return;
    }

    const qty = Math.floor(buyAmount / price);
    if (qty <= 0) return;

    await this.executeTrade(userId, {
      symbol,
      stock_name: stockName,
      action: 'BUY',
      price,
      qty,
      reason: `AI信号:「${insight.signal.rating}」${insight.signal.reasons ? insight.signal.reasons.join(';') : ''}`,
      ai_score: insight.signal.score,
      ai_rating: insight.signal.rating
    });
  }

  /**
   * 处理卖出信号
   */
  async handleSellSignal(userId, insight, price, cfg, positions) {
    const symbol = insight.symbol.toString();
    const pos = positions.find(p => p.symbol === symbol);
    
    if (!pos || pos.qty <= 0) return; // 没有持仓就不卖

    // 检查间隔限制
    if (!this.checkInterval(userId, symbol, cfg.min_interval_min)) return;

    // 止损/止盈已经在 checkStopProfit 中处理过，
    // 这里只卖一半仓位作为AI信号减仓
    const sellQty = Math.max(Math.floor(pos.qty * 0.5), 1);

    await this.executeTrade(userId, {
      symbol,
      stock_name: pos.stock_name,
      action: 'SELL',
      price,
      qty: sellQty,
      reason: `AI信号:「${insight.signal.rating}」${insight.signal.reasons ? insight.signal.reasons.join(';') : ''}`,
      ai_score: insight.signal.score,
      ai_rating: insight.signal.rating
    });
  }

  /**
   * 检查交易间隔
   */
  checkInterval(userId, symbol, minIntervalMin) {
    const key = `${userId}:${symbol}`;
    const last = this.lastTradeTimes[key];
    const now = Date.now();
    if (last && (now - last) < minIntervalMin * 60 * 1000) {
      return false;
    }
    this.lastTradeTimes[key] = now;
    return true;
  }

  /**
   * 执行交易（写数据库）
   */
  async executeTrade(userId, trade) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      
      const cost = trade.price * trade.qty;

      // 检查余额（买入时）
      if (trade.action === 'BUY') {
        const [u] = await conn.query('SELECT balance FROM users WHERE id = ?', [userId]);
        if (parseFloat(u[0].balance) < cost) {
          throw new Error('余额不足');
        }
      }

      // 更新余额
      await conn.query(
        `UPDATE users SET balance = balance ${trade.action === 'BUY' ? '-' : '+'} ? WHERE id = ?`,
        [cost, userId]
      );

      // 记录交易
      const qty = Math.abs(trade.qty);
      const signQty = trade.action === 'SELL' ? -qty : qty;
      const tradeDate = new Date().toISOString().split('T')[0];
      await conn.query(
        'INSERT INTO trade_logs (user_id, symbol, stock_name, action_type, price, qty, trade_date) VALUES (?,?,?,?,?,?,?)',
        [userId, trade.symbol, trade.stock_name, trade.action === 'SELL' ? 'SELL' : 'BUY', trade.price, signQty, tradeDate]
      );

      // 记录自动交易日志
      await conn.query(
        'INSERT INTO auto_trade_logs (user_id, symbol, stock_name, action_type, price, qty, reason, ai_score, ai_rating, status) VALUES (?,?,?,?,?,?,?,?,?,"SUCCESS")',
        [userId, trade.symbol, trade.stock_name, trade.action, trade.price, Math.abs(trade.qty), trade.reason, trade.ai_score, trade.ai_rating]
      );

      await conn.commit();
      const actionEmoji = trade.action === 'BUY' ? '🟢买入' : '🔴卖出';
      console.log(`[AutoTrader] ${actionEmoji} ${trade.stock_name} ${trade.symbol} ${trade.qty}股 @ ¥${trade.price.toFixed(2)} | ${trade.reason}`);
    } catch (e) {
      await conn.rollback();
      console.error(`[AutoTrader] ❌ 交易失败 ${trade.symbol}: ${e.message}`);
      // 记录失败日志
      try {
        await conn.query(
          'INSERT INTO auto_trade_logs (user_id, symbol, stock_name, action_type, price, qty, reason, status, error_msg) VALUES (?,?,?,?,?,?,?,?,"FAILED",?)',
          [userId, trade.symbol, trade.stock_name, trade.action, trade.price, Math.abs(trade.qty), trade.reason, e.message]
        );
      } catch(e2) {}
    } finally {
      conn.release();
    }
  }

  /**
   * 获取最新行情
   */
  async fetchPrices(symbols) {
    if (!symbols || symbols.length === 0) return {};
    const query = symbols.map(s => {
      const c = s.toString().trim();
      if (c.length === 5) return `r_hk${c}`;
      if (c.startsWith('60') || c.startsWith('68')) return `sh${c}`;
      return `sz${c}`;
    }).join(',');
    try {
      const res = await axios.get(`http://qt.gtimg.cn/q=${query}&_=${Date.now()}`, { 
        responseType: 'arraybuffer', timeout: 5000 
      });
      const data = iconv.decode(res.data, 'gbk');
      const results = {};
      data.split(';').forEach(line => {
        const parts = line.split('~');
        if (parts.length > 3) {
          const rawCode = parts[0].split('=')[0].split('_').pop().replace(/hk|sh|sz/g, '');
          results[rawCode] = parseFloat(parts[3]);
        }
      });
      return results;
    } catch (e) { return {}; }
  }
}

module.exports = AutoTrader;
