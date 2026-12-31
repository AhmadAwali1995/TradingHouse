import type {
  IChartApiBase,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from 'lightweight-charts'
import type { CanvasRenderingTarget2D } from 'fancy-canvas'

const FLAG_COLOR: Record<1 | 2, string> = {
  1: '#2962ff',
  2: '#ef5350',
}

class FlagMarksRenderer implements IPrimitivePaneRenderer {
  private readonly chart: IChartApiBase<Time> | null
  private readonly series: ISeriesApi<SeriesType, Time> | null
  private readonly flags: Map<number, 1 | 2>
  private readonly lows: Map<number, number>

  constructor(
    chart: IChartApiBase<Time> | null,
    series: ISeriesApi<SeriesType, Time> | null,
    flags: Map<number, 1 | 2>,
    lows: Map<number, number>,
  ) {
    this.chart = chart
    this.series = series
    this.flags = flags
    this.lows = lows
  }

  draw(target: CanvasRenderingTarget2D) {
    const chart = this.chart
    const series = this.series
    if (!chart || !series || this.flags.size === 0) {
      return
    }

    target.useMediaCoordinateSpace(({ context: ctx }) => {
      const spacing = chart.timeScale().options().barSpacing
      const half = Math.max(4, Math.min(spacing * 0.42, 12))
      ctx.lineWidth = 4
      ctx.lineCap = 'butt'
      for (const [time, flag] of this.flags) {
        const low = this.lows.get(time)
        if (low === undefined) {
          continue
        }
        const x = chart.timeScale().timeToCoordinate(time as Time)
        const y = series.priceToCoordinate(low)
        if (x === null || y === null) {
          continue
        }
        ctx.strokeStyle = FLAG_COLOR[flag]
        ctx.beginPath()
        ctx.moveTo(x - half, y + 8)
        ctx.lineTo(x + half, y + 8)
        ctx.stroke()
      }
    })
  }
}

class FlagMarksPaneView implements IPrimitivePaneView {
  private readonly primitive: FlagMarksPrimitive

  constructor(primitive: FlagMarksPrimitive) {
    this.primitive = primitive
  }

  renderer() {
    return new FlagMarksRenderer(this.primitive.chart, this.primitive.series, this.primitive.flags, this.primitive.lows)
  }

  zOrder() {
    return 'top' as const
  }
}

export class FlagMarksPrimitive implements ISeriesPrimitive<Time> {
  chart: IChartApiBase<Time> | null = null
  series: ISeriesApi<SeriesType, Time> | null = null
  flags = new Map<number, 1 | 2>()
  lows = new Map<number, number>()
  private requestUpdate: (() => void) | null = null
  private readonly paneView = new FlagMarksPaneView(this)

  attached(param: SeriesAttachedParameter<Time, SeriesType>) {
    this.chart = param.chart
    this.series = param.series
    this.requestUpdate = param.requestUpdate
  }

  detached() {
    this.chart = null
    this.series = null
    this.requestUpdate = null
  }

  setMarks(flags: Record<number, 1 | 2>, candles: { time: number; low: number }[]) {
    this.flags = new Map(Object.entries(flags).map(([time, flag]) => [Number(time), flag]))
    this.lows = new Map(candles.map((candle) => [candle.time, candle.low]))
    this.requestUpdate?.()
  }

  updateAllViews() {}

  paneViews() {
    return [this.paneView]
  }
}
