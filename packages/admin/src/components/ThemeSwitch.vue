<template>
  <button
    type="button"
    class="daynight-button"
    :class="{ 'theme-dark': isDark }"
    role="switch"
    aria-label="夜间模式"
    :aria-checked="isDark"
    :title="isDark ? '切换到日间模式' : '切换到夜间模式'"
    @click="toggleTheme"
  >
    <span class="daynight-sky" aria-hidden="true">
      <span class="daynight-stars"></span>
      <span class="daynight-disc"></span>
      <span class="daynight-cloud"></span>
    </span>
  </button>
</template>

<script setup>
import { onMounted, ref } from 'vue';

const isDark = ref(localStorage.getItem('theme') === 'dark');

const applyTheme = () => {
  if (isDark.value) {
    document.body.setAttribute('arco-theme', 'dark');
  } else {
    document.body.removeAttribute('arco-theme');
  }
  localStorage.setItem('theme', isDark.value ? 'dark' : 'light');
};

const toggleTheme = () => {
  isDark.value = !isDark.value;
  applyTheme();
};

onMounted(applyTheme);
</script>

<style scoped lang="css" src="../../../miniprogram/styles/daynight.wxss"></style>
<style scoped>
.daynight-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  min-height: 36px;
  padding: 0;
  border: 0;
  border-radius: 18px;
  background: transparent;
  cursor: pointer;
}

.daynight-button:focus-visible {
  outline: 2px solid rgb(var(--primary-6));
  outline-offset: 2px;
}
</style>
