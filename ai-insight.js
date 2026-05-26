/**
 * AI MARKET INSIGHTS 增强引擎
 * 为每个监控标的生成多维分析数据
 */

// 解析腾讯行情返回值
function parseTencentQuote(line) {
  if (!line || line.indexOf('~') < 0) return null;
  const parts = line.split('~');
  // 从 v_market_code="..." 提取
  const rawCode = parts[0] ? parts[0].split('=')[0].split('_').pop().replace(/hk|sh|sz/g, '') : '';
  return {
    code: rawCode,
    name: parts[1] || '',
    price: parseFloat(parts[3]) || 0,
    yesterdayClose: parseFloat(parts[4]) || 0,
    open: parseFloat(parts[5]) || 0,
    volume: parseInt(parts[6]) || 0, // 手
    change: parseFloat(parts[31]) || 0,
    changePct: parseFloat(parts[32]) || 0,
    high: parseFloat(parts[33]) || 0,
    low: parseFloat(parts[34]) || 0,
    turnover: parseFloat(parts[37]) || 0, // 成交额
    turnoverRate: parseFloat(parts[38]) || 0, // 换手率
    pe: parseFloat(parts[39]) || 0,
    amplitude: parseFloat(parts[43]) || 0, // 振幅
    marketCap: parts[45] || '0', // 流通市值 (亿)
    totalMarketCap: parts[46] || '0', // 总市值 (亿)
    pb: parseFloat(parts[47]) || 0,
    // 下面是一些额外的腾讯行情字段
    // 涨速
  };
}

// 分析信号生成
function generateSignal(data) {
  const { changePct, amplitude, turnoverRate, volume, price, yesterdayClose, pe } = data;
  let score = 0;
  const signals = [];
  const reasons = [];

  // 1. 价格动量 (今日涨跌)
  if (changePct > 2.5) { score += 2; signals.push('📈 强势上攻'); reasons.push('涨幅>2.5%'); }
  else if (changePct > 1) { score += 1; signals.push('📈 温和上涨'); reasons.push('涨幅1%~2.5%'); }
  else if (changePct < -2.5) { score -= 2; signals.push('📉 大幅回调'); reasons.push('跌幅>2.5%'); }
  else if (changePct < -1) { score -= 1; signals.push('📉 弱势整理'); reasons.push('跌幅1%~2.5%'); }
  else { signals.push('➡️ 横盘震荡'); }

  // 2. 量能分析
  if (turnoverRate > 5) { score += 1; signals.push('🔥 量能异常'); reasons.push('换手率>5%'); }
  else if (turnoverRate > 2) { 
    // 温和放量
    if (changePct > 0) { score += 1; signals.push('📊 价量齐升'); reasons.push('换手率2%~5%, 上涨'); }
    else { score -= 0.5; signals.push('📊 放量下跌'); reasons.push('换手率2%~5%, 下跌'); }
  }

  // 3. 振幅分析
  if (amplitude > 5) { 
    if (changePct > 0) { score += 1; signals.push('⚡ 大振幅拉升'); reasons.push('振幅>5%, 收涨'); }
    else { score -= 1; signals.push('⚡ 剧烈波动'); reasons.push('振幅>5%, 收跌'); }
  }

  // 4. 距离均线分析 (模拟: 昨收偏离度)
  if (yesterdayClose > 0) {
    const offPct = (price - yesterdayClose) / yesterdayClose * 100;
    if (offPct > 3) { score -= 0.5; reasons.push('短线偏离均线>3%, 有回调压力'); }
    else if (offPct < -3) { score += 0.5; reasons.push('超跌偏离均线>3%, 可能有反弹'); }
  }

  // 5. PE估值
  if (pe > 80 && pe < 500) { score -= 0.5; reasons.push('PE偏高(' + pe.toFixed(1) + ')'); }
  else if (pe > 0 && pe < 20) { score += 1; reasons.push('PE偏低(' + pe.toFixed(1) + '), 估值洼地'); }

  let rating, color;
  if (score >= 2) { rating = '强烈关注'; color = '#00ff88'; }
  else if (score >= 0.5) { rating = '积极看多'; color = '#66ffaa'; }
  else if (score >= -0.5) { rating = '中性观望'; color = '#ffcc00'; }
  else if (score >= -1.5) { rating = '谨慎看空'; color = '#ff8844'; }
  else { rating = '风险警示'; color = '#ff3366'; }

  return {
    score: Math.round(score * 100) / 100,
    rating,
    color,
    signals: [...new Set(signals)].join(' '),
    reasons: reasons.slice(0, 3)
  };
}

// 生成AI分析摘要
function generateSummary(name, data, signal) {
  const { changePct, price, yesterdayClose, turnoverRate } = data;
  const pctStr = changePct >= 0 ? `+${changePct.toFixed(2)}%` : `${changePct.toFixed(2)}%`;
  
  let base = `${name}当前¥${price.toFixed(2)}，今日${changePct >= 0 ? '上涨' : '下跌'}${pctStr}`;
  
  if (Math.abs(changePct) > 3) {
    base += `，波动较大`;
  } else if (Math.abs(changePct) > 1) {
    base += `，温和波动`;
  } else {
    base += `，窄幅运行`;
  }

  if (turnoverRate > 5) {
    base += `，换手率${turnoverRate.toFixed(1)}%显示交投活跃`;
  } else if (turnoverRate < 0.5) {
    base += `，交投清淡`;
  }

  if (signal.reasons.length > 0) {
    base += `。关注要点：${signal.reasons.slice(0, 2).join('；')}`;
  }

  return base;
}

// 计算相对强度 (与大盘对比，基于涨跌幅)
function calcRelativeStrength(data) {
  const { changePct } = data;
  if (changePct > 2) return { level: '强于大盘', icon: '💪', color: '#00ff88' };
  if (changePct > 0) return { level: '略强于大盘', icon: '👍', color: '#66ffaa' };
  if (changePct > -1) return { level: '同步大盘', icon: '➡️', color: '#ffcc00' };
  if (changePct > -2.5) return { level: '弱于大盘', icon: '👎', color: '#ff8844' };
  return { level: '明显弱于大盘', icon: '⚠️', color: '#ff3366' };
}

// 主处理函数
async function processWatchlist(stocks, rawQuotesData) {
  if (!stocks || stocks.length === 0) return [];

  // 解析每条行情
  const quoteMap = {};
  const lines = rawQuotesData.split(';');
  for (const line of lines) {
    if (!line.trim() || line.indexOf('~') < 0) continue;
    const parsed = parseTencentQuote(line);
    if (parsed && parsed.code) {
      quoteMap[parsed.code] = parsed;
    }
  }

  const results = [];
  for (const stock of stocks) {
    const symbol = stock.symbol.toString().trim();
    const quote = quoteMap[symbol];
    
    if (!quote || !quote.price) {
      results.push({
        symbol: stock.symbol,
        name: stock.name,
        sector: stock.sector || '',
        tag: stock.ai_tag || '',
        price: 'N/A',
        change: 'N/A',
        changePct: 0,
        status: '⚪',
        signal: { rating: '暂无数据', color: '#555' },
        relativeStrength: { level: '', icon: '' },
        summary: '无法获取实时行情',
        detailRows: null
      });
      continue;
    }

    const signal = generateSignal(quote);
    const strength = calcRelativeStrength(quote);
    const summary = generateSummary(stock.name, quote, signal);

    // 构建详情字段 (用于动态表格)
    const detailRows = [
      { label: '实时价', value: `¥${quote.price.toFixed(2)}`, color: quote.change >= 0 ? '#00ff88' : '#ff3366', bold: true },
      { label: '涨跌幅', value: `${quote.changePct >= 0 ? '+' : ''}${quote.changePct.toFixed(2)}%`, color: quote.change >= 0 ? '#00ff88' : '#ff3366' },
      { label: '涨跌额', value: `${quote.change >= 0 ? '+' : ''}${quote.change.toFixed(2)}`, color: quote.change >= 0 ? '#00ff88' : '#ff3366' },
      { label: '今开', value: `¥${quote.open.toFixed(2)}` },
      { label: '最高', value: `¥${quote.high.toFixed(2)}` },
      { label: '最低', value: `¥${quote.low.toFixed(2)}` },
      { label: '昨收', value: `¥${quote.yesterdayClose.toFixed(2)}` },
      { label: '振幅', value: `${quote.amplitude.toFixed(2)}%` },
      { label: '换手率', value: `${quote.turnoverRate.toFixed(2)}%` },
      { label: '成交额', value: formatAmount(quote.turnover) },
      { label: '市盈(PE)', value: quote.pe ? quote.pe.toFixed(2) : '-' },
    ];

    results.push({
      symbol: stock.symbol,
      name: stock.name,
      sector: stock.sector || '',
      tag: stock.ai_tag || '',
      price: `¥${quote.price.toFixed(2)}`,
      change: `${quote.changePct >= 0 ? '+' : ''}${quote.changePct.toFixed(2)}%`,
      changePct: quote.changePct,
      status: quote.changePct >= 0 ? '🟢' : '🔴',
      signal,
      relativeStrength: strength,
      summary,
      detailRows,
      quote
    });
  }

  return results;
}

function formatAmount(val) {
  if (!val) return '0';
  if (val >= 1e8) return (val / 1e8).toFixed(2) + '亿';
  if (val >= 1e4) return (val / 1e4).toFixed(2) + '万';
  return val.toFixed(0);
}

module.exports = { processWatchlist, parseTencentQuote, generateSignal, generateSummary };
