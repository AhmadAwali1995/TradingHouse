import type { Candle } from '../candles'
import { accountMove, positionExitTime, positionTrigger } from '../drawings/position'
import type { LaNweSettings } from '../indicators'
import type { MaRibbonSettings } from '../indicators/maRibbon/maRibbon'
import type { RewardRatio, StrategyEntrySettings, StrategyId } from '../strategies'
import { betterRsiStrategy } from '../strategies/betterRsi'
import { luxAlgoEnhStrategy } from '../strategies/luxAlgoEnh'
import { rsiEnhStrategy } from '../strategies/rsiEnh'
import { DEFAULT_DC_SETTINGS, type DcSettings } from '../indicators/donchian/donchian'
import { buildMaDcDynamicOrders } from '../strategies/maDcDynamic'
import { buildSmaDcOrders, type SmaDcRatio } from '../strategies/smaDc'

export type BacktestTrade = {
  time: number
  exitTime: number | null
  side: 'long'
  result: 'target' | 'stop' | 'signal' | 'open'
  profit: number
}

export type BacktestResult = {
  positions: number
  openPositions: number
  longs: number
  wins: number
  losses: number
  winRate: number
  profitFactor: number | null
  maxDrawdown: number
  maxDrawdownPercent: number
  endingBalance: number
  profit: number
  roiPercent: number
  trades: BacktestTrade[]
}

function compoundProfits(trades: BacktestTrade[], stakes: number[], amount: number) {
  const order = trades
    .map((trade, index) => ({ trade, stake: stakes[index] ?? amount, index }))
    .sort((left, right) => left.trade.time - right.trade.time || left.index - right.index)

  let balance = amount
  let cursor = 0
  while (cursor < order.length) {
    const start = order[cursor].trade.time
    let end = cursor + 1
    while (end < order.length && order[end].trade.time === start) {
      end += 1
    }
    const entryBalance = balance
    for (let index = cursor; index < end; index += 1) {
      const item = order[index]
      if (item.trade.result === 'open' || item.stake <= 0) {
        continue
      }
      const move = item.trade.profit / item.stake
      const portion = amount > 0 ? item.stake / amount : 1
      item.trade.profit = entryBalance * portion * move
    }
    const closed = order
      .slice(cursor, end)
      .filter((item) => item.trade.result !== 'open')
      .sort((left, right) => (left.trade.exitTime ?? left.trade.time) - (right.trade.exitTime ?? right.trade.time))
    for (const item of closed) {
      balance += item.trade.profit
    }
    cursor = end
  }
}

export function runSmaDcBacktest(input: {
  candles: Candle[]
  rewardRatio: SmaDcRatio
  from: number
  to: number
  amount: number
  maRibbonSettings: MaRibbonSettings
  requireAboveSlowMa: boolean
  dcSettings?: DcSettings
}): BacktestResult {
  const history = input.candles.filter((candle) => candle.time <= input.to)
  const drawings = buildSmaDcOrders(
    history,
    input.maRibbonSettings,
    input.rewardRatio,
    input.requireAboveSlowMa,
    input.dcSettings ?? DEFAULT_DC_SETTINGS,
  )
  const trades: BacktestTrade[] = []
  const stakes: number[] = []

  for (const drawing of drawings) {
    if (drawing.startTime < input.from || drawing.startTime > input.to) {
      continue
    }
    const trigger = positionTrigger(drawing, history)
    const naturalExit = positionExitTime(drawing, history)
    const closedOnSignal = naturalExit !== null && drawing.endTime < naturalExit
    let profit = 0
    let result: BacktestTrade['result'] = 'open'
    let exitTime = naturalExit
    if (closedOnSignal) {
      const exitCandle = history.find((candle) => candle.time === drawing.endTime)
      const exitPrice = exitCandle?.close ?? drawing.entryPrice
      profit = accountMove(input.amount, drawing.entryPrice, exitPrice)
      result = 'signal'
      exitTime = drawing.endTime
    } else if (trigger === 'target') {
      profit = accountMove(input.amount, drawing.entryPrice, drawing.targetPrice)
      result = 'target'
    } else if (trigger === 'stop') {
      profit = accountMove(input.amount, drawing.entryPrice, drawing.stopPrice)
      result = 'stop'
    }
    trades.push({ time: drawing.startTime, exitTime, side: 'long', result, profit })
    stakes.push(input.amount)
  }

  compoundProfits(trades, stakes, input.amount)
  trades.sort((left, right) => left.time - right.time)

  let grossProfit = 0
  let grossLoss = 0
  let wins = 0
  let losses = 0
  let profit = 0
  for (const trade of trades) {
    if (trade.result === 'target' || (trade.result === 'signal' && trade.profit > 0)) {
      wins += 1
      grossProfit += trade.profit
      profit += trade.profit
    } else if (trade.result === 'stop' || (trade.result === 'signal' && trade.profit < 0)) {
      losses += 1
      grossLoss += Math.abs(trade.profit)
      profit += trade.profit
    }
  }

  const closed = trades
    .filter((trade) => trade.result !== 'open')
    .sort((left, right) => (left.exitTime ?? left.time) - (right.exitTime ?? right.time))
  let equity = input.amount
  let peak = input.amount
  let maxDrawdown = 0
  let maxDrawdownPercent = 0
  for (const trade of closed) {
    equity += trade.profit
    if (equity > peak) {
      peak = equity
    }
    const drop = peak - equity
    if (drop > maxDrawdown) {
      maxDrawdown = drop
      maxDrawdownPercent = peak > 0 ? (drop / peak) * 100 : 0
    }
  }

  const closedCount = wins + losses
  return {
    positions: trades.length,
    openPositions: trades.filter((trade) => trade.result === 'open').length,
    longs: trades.length,
    wins,
    losses,
    winRate: closedCount > 0 ? (wins / closedCount) * 100 : 0,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
    maxDrawdown,
    maxDrawdownPercent,
    endingBalance: input.amount + profit,
    profit,
    roiPercent: input.amount > 0 ? (profit / input.amount) * 100 : 0,
    trades,
  }
}

export function runMaDcDynamicBacktest(input: {
  candles: Candle[]
  rewardRatio: SmaDcRatio
  from: number
  to: number
  amount: number
  maRibbonSettings: MaRibbonSettings
  dcSettings?: DcSettings
}): BacktestResult {
  const history = input.candles.filter((candle) => candle.time <= input.to)
  const drawings = buildMaDcDynamicOrders(
    history,
    input.maRibbonSettings,
    input.rewardRatio,
    input.dcSettings ?? DEFAULT_DC_SETTINGS,
  )
  const trades: BacktestTrade[] = []
  const stakes: number[] = []

  for (const drawing of drawings) {
    if (drawing.startTime < input.from || drawing.startTime > input.to) {
      continue
    }
    let profit = 0
    let result: BacktestTrade['result'] = 'open'
    let exitTime: number | null = null
    if ((drawing.exitKind === 'basis' || drawing.exitKind === 'stop') && drawing.signalPrice !== undefined) {
      profit = accountMove(input.amount, drawing.entryPrice, drawing.signalPrice)
      result = 'stop'
      exitTime = drawing.endTime
    } else if (drawing.exitKind === 'trail' && drawing.signalPrice !== undefined) {
      profit = accountMove(input.amount, drawing.entryPrice, drawing.signalPrice)
      result = 'signal'
      exitTime = drawing.endTime
    } else if (drawing.exitKind === 'target') {
      profit = accountMove(input.amount, drawing.entryPrice, drawing.targetPrice)
      result = 'target'
      exitTime = drawing.endTime
    }
    trades.push({ time: drawing.startTime, exitTime, side: 'long', result, profit })
    stakes.push(input.amount)
  }

  compoundProfits(trades, stakes, input.amount)
  trades.sort((left, right) => left.time - right.time)

  let grossProfit = 0
  let grossLoss = 0
  let wins = 0
  let losses = 0
  let profit = 0
  for (const trade of trades) {
    if (trade.result === 'target' || ((trade.result === 'signal' || trade.result === 'stop') && trade.profit > 0)) {
      wins += 1
      grossProfit += trade.profit
      profit += trade.profit
    } else if (trade.result === 'stop' || (trade.result === 'signal' && trade.profit < 0)) {
      losses += 1
      grossLoss += Math.abs(trade.profit)
      profit += trade.profit
    }
  }

  const closed = trades
    .filter((trade) => trade.result !== 'open')
    .sort((left, right) => (left.exitTime ?? left.time) - (right.exitTime ?? right.time))
  let equity = input.amount
  let peak = input.amount
  let maxDrawdown = 0
  let maxDrawdownPercent = 0
  for (const trade of closed) {
    equity += trade.profit
    if (equity > peak) {
      peak = equity
    }
    const drop = peak - equity
    if (drop > maxDrawdown) {
      maxDrawdown = drop
      maxDrawdownPercent = peak > 0 ? (drop / peak) * 100 : 0
    }
  }

  const closedCount = wins + losses
  return {
    positions: trades.length,
    openPositions: trades.filter((trade) => trade.result === 'open').length,
    longs: trades.length,
    wins,
    losses,
    winRate: closedCount > 0 ? (wins / closedCount) * 100 : 0,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
    maxDrawdown,
    maxDrawdownPercent,
    endingBalance: input.amount + profit,
    profit,
    roiPercent: input.amount > 0 ? (profit / input.amount) * 100 : 0,
    trades,
  }
}

const STRATEGIES_BY_ID = {
  betterRsi: betterRsiStrategy,
  luxAlgoEnh: luxAlgoEnhStrategy,
  rsiEnh: rsiEnhStrategy,
} as const

export function runLuxAlgoBacktest(input: {
  candles: Candle[]
  rewardRatio: RewardRatio
  from: number
  to: number
  amount: number
  strategyId: StrategyId
  laNweSettings: LaNweSettings
  entries: StrategyEntrySettings
}): BacktestResult {
  const history = input.candles.filter((candle) => candle.time <= input.to)
  const drawings = STRATEGIES_BY_ID[input.strategyId].positions({
    candles: history,
    rewardRatio: input.rewardRatio,
    laNweSettings: input.laNweSettings,
    entries: input.entries,
  })
  const trades: BacktestTrade[] = []
  const stakes: number[] = []

  for (const drawing of drawings) {
    if (drawing.type !== 'longPosition' || drawing.startTime < input.from || drawing.startTime > input.to) {
      continue
    }
    const trigger = positionTrigger(drawing, history)
    const naturalExit = positionExitTime(drawing, history)
    const closedOnSignal = naturalExit !== null && drawing.endTime < naturalExit
    const stake = input.amount * (drawing.portion ?? 1)
    let profit = 0
    let result: BacktestTrade['result'] = 'open'
    let exitTime = naturalExit
    if (closedOnSignal) {
      const exitCandle = history.find((candle) => candle.time === drawing.endTime)
      const exitPrice = exitCandle?.close ?? drawing.entryPrice
      profit = accountMove(stake, drawing.entryPrice, exitPrice)
      result = 'signal'
      exitTime = drawing.endTime
    } else if (trigger === 'target') {
      profit = accountMove(stake, drawing.entryPrice, drawing.targetPrice)
      result = 'target'
    } else if (trigger === 'stop') {
      profit = accountMove(stake, drawing.entryPrice, drawing.stopPrice)
      result = 'stop'
    }
    trades.push({ time: drawing.startTime, exitTime, side: 'long', result, profit })
    stakes.push(stake)
  }

  compoundProfits(trades, stakes, input.amount)
  trades.sort((left, right) => left.time - right.time)

  let grossProfit = 0
  let grossLoss = 0
  let wins = 0
  let losses = 0
  let profit = 0
  for (const trade of trades) {
    if (trade.result === 'target' || (trade.result === 'signal' && trade.profit > 0)) {
      wins += 1
      grossProfit += trade.profit
      profit += trade.profit
    } else if (trade.result === 'stop' || (trade.result === 'signal' && trade.profit < 0)) {
      losses += 1
      grossLoss += Math.abs(trade.profit)
      profit += trade.profit
    }
  }

  const closed = trades
    .filter((trade) => trade.result !== 'open')
    .sort((left, right) => (left.exitTime ?? left.time) - (right.exitTime ?? right.time))
  let equity = input.amount
  let peak = input.amount
  let maxDrawdown = 0
  let maxDrawdownPercent = 0
  for (const trade of closed) {
    equity += trade.profit
    if (equity > peak) {
      peak = equity
    }
    const drop = peak - equity
    if (drop > maxDrawdown) {
      maxDrawdown = drop
      maxDrawdownPercent = peak > 0 ? (drop / peak) * 100 : 0
    }
  }

  const closedCount = wins + losses
  return {
    positions: trades.length,
    openPositions: trades.filter((trade) => trade.result === 'open').length,
    longs: trades.length,
    wins,
    losses,
    winRate: closedCount > 0 ? (wins / closedCount) * 100 : 0,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
    maxDrawdown,
    maxDrawdownPercent,
    endingBalance: input.amount + profit,
    profit,
    roiPercent: input.amount > 0 ? (profit / input.amount) * 100 : 0,
    trades,
  }
}
