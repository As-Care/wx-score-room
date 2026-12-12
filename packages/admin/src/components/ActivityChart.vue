<template>
  <div class="activity-chart">
    <div class="legend">
      <button type="button" :aria-pressed="showRooms" @click="showRooms = !showRooms">
        <i class="green" /> 新建房间（左轴）
      </button>
      <button type="button" :aria-pressed="showBills" @click="showBills = !showBills">
        <i class="blue" /> 记账笔数（右轴）
      </button>
    </div>
    <div v-if="days.length" class="plot">
      <div v-for="tick in ticks" :key="tick" class="grid-line" :style="{ bottom: tick * 20 + '%' }">
        <span v-show="showRooms" class="left">{{ tick * roomStep }}</span>
        <span v-show="showBills" class="right">{{ tick * billStep }}</span>
      </div>
      <svg v-if="showBills" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <polyline :points="line" fill="none" stroke="currentColor" stroke-width="3"
          vector-effect="non-scaling-stroke" stroke-linejoin="round" />
      </svg>
      <div v-for="(day, i) in days" :key="day.day" tabindex="0" class="day"
        :aria-label="day.day + '，新建房间 ' + day.rooms + ' 个，记账 ' + day.transactions + ' 笔'">
        <i v-if="showRooms" class="bar green" :style="{ height: day.rooms / roomStep * 20 + '%' }" />
        <i v-if="showBills" class="point blue" :style="{ bottom: day.transactions / billStep * 20 + '%' }" />
        <span class="date">{{ day.label }}</span>
        <div class="details" :class="{ 'align-end': i >= days.length / 2 }" aria-hidden="true">
          <strong>{{ day.day }}</strong>
          <div v-if="showRooms"><i class="green" /> 新建房间 {{ day.rooms }} 个</div>
          <div v-if="showBills"><i class="blue" /> 记账 {{ day.transactions }} 笔</div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue';

const props = defineProps({ days: { type: Array, required: true } });
const showRooms = ref(true);
const showBills = ref(true);
const ticks = [0, 1, 2, 3, 4, 5];

// 两个轴各分五格，刻度取整数；全为零时也保留 0–5 的范围。
const step = key => Math.max(1, Math.ceil(Math.max(...props.days.map(day => day[key])) / 5));
const roomStep = computed(() => step('rooms'));
const billStep = computed(() => step('transactions'));
const line = computed(() => props.days.map((day, i) => {
  const x = (i + 0.5) * 100 / props.days.length;
  return x + ',' + (100 - day.transactions / billStep.value * 20);
}).join(' '));
</script>

<style scoped>
.activity-chart {
  flex: 1;
  min-height: 220px;
  display: flex;
  flex-direction: column;
  font-size: 12px;
  color: var(--color-text-2);
  font-variant-numeric: tabular-nums;
}
.legend {
  text-align: center;
}
.legend button {
  background: transparent;
  border: 0;
  color: inherit;
  cursor: pointer;
  font: inherit;
  padding: 4px 8px;
}
.legend button[aria-pressed="false"] {
  opacity: 0.5;
  text-decoration: line-through;
}
i {
  display: inline-block;
  width: 12px;
  height: 8px;
  border-radius: 3px;
}
.green { background: linear-gradient(#06d6a0, #0b9b77); }
.blue { background: #0096c7; }
.plot {
  display: flex;
  position: relative;
  flex: 1;
  margin: 20px 45px 30px;
}
.grid-line {
  position: absolute;
  width: 100%;
  border-bottom: 1px dashed var(--color-border-2);
}
.grid-line span { position: absolute; transform: translateY(-50%); }
.left { right: calc(100% + 8px); }
.right { left: calc(100% + 8px); }
svg {
  position: absolute;
  width: 100%;
  height: 100%;
  color: #0096c7;
  overflow: visible;
  z-index: 1;
  pointer-events: none;
}
.day {
  flex: 1;
  position: relative;
  display: flex;
  align-items: flex-end;
  justify-content: center;
}
.day:hover, .day:focus { background: rgba(11, 155, 119, 0.07); }
.bar { width: min(50%, 32px); border-radius: 7px 7px 2px 2px; }
.point {
  position: absolute;
  z-index: 2;
  width: 10px;
  height: 10px;
  border: 2px solid white;
  border-radius: 50%;
  transform: translateY(50%);
}
.date { position: absolute; top: calc(100% + 8px); }
.details {
  display: none;
  position: absolute;
  top: 15%;
  left: 55%;
  padding: 10px 14px;
  line-height: 1.9;
  white-space: nowrap;
  background: var(--color-bg-popup);
  box-shadow: 0 4px 20px rgba(0, 0, 0, 0.15);
  border-radius: 8px;
  pointer-events: none;
  z-index: 3;
}
.align-end { left: auto; right: 55%; }
.day:hover .details, .day:focus-visible .details { display: block; }
</style>
