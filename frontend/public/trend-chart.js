// Wykres trendu: mediana ceny za m² w kwartałach (Chart.js, jedna seria).
/* global Chart */
import { fmtInt, fmtPricePerM2, fmtPeriod, countLabel } from './format.js';

const LINE = '#257de0';
const GRID = '#e7e7e7';
const INK_2 = '#595959';

let chart = null;

export function destroyTrendChart() {
  if (chart) {
    chart.destroy();
    chart = null;
  }
}

export function renderTrendChart(canvas, trend) {
  destroyTrendChart();
  if (typeof Chart === 'undefined') return false;

  Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
  Chart.defaults.color = INK_2;

  chart = new Chart(canvas, {
    type: 'line',
    data: {
      labels: trend.map((t) => fmtPeriod(t.period)),
      datasets: [{
        label: 'Mediana ceny za m²',
        data: trend.map((t) => t.median_price_per_m2),
        borderColor: LINE,
        backgroundColor: LINE,
        borderWidth: 2,
        pointRadius: 4,
        pointHoverRadius: 6,
        pointBackgroundColor: LINE,
        pointBorderColor: '#ffffff',
        pointBorderWidth: 2,
        tension: 0.2,
        spanGaps: true,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          displayColors: false,
          callbacks: {
            title: (items) => (items.length ? items[0].label : ''),
            label: (ctx) => `Mediana: ${fmtPricePerM2(ctx.parsed.y)}`,
            afterLabel: (ctx) => countLabel(trend[ctx.dataIndex]?.count ?? 0),
          },
        },
      },
      scales: {
        x: {
          grid: { display: false },
          border: { color: '#c2c2c2' },
          ticks: { maxRotation: 0, autoSkip: true, autoSkipPadding: 12 },
        },
        y: {
          grid: { color: GRID },
          border: { display: false },
          ticks: { callback: (v) => fmtInt(v), maxTicksLimit: 6 },
          title: { display: true, text: 'zł/m²' },
        },
      },
    },
  });
  return true;
}
