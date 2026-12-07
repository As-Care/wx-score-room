<template>
  <label class="block custom-switch cursor-pointer outline-none border-none" for="theme-switch">
    <div class="moon">
      <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" style="width: 20px; height: 20px; color: #a0aec0; border: none;">
        <path d="M21 13.9066C19.805 14.6253 18.4055 15.0386 16.9095 15.0386C12.5198 15.0386 8.9612 11.4801 8.9612 7.09034C8.9612 5.59439 9.37447 4.19496 10.0931 3C6.03221 3.91866 3 7.5491 3 11.8878C3 16.9203 7.07968 21 12.1122 21C16.451 21 20.0815 17.9676 21 13.9066Z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </div>
    <div class="sun">
      <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" style="width: 19px; height: 19px; color: #ffb703; border: none;">
        <path d="M12 23V22M4.22183 19.7782L4.92893 19.0711M1 12H2M4.22183 4.22183L4.92893 4.92893M12 2V1M19.0711 4.92893L19.7782 4.22183M22 12H23M19.0711 19.0711L19.7782 19.7782M18 12C18 15.3137 15.3137 18 12 18C8.68629 18 6 15.3137 6 12C6 8.68629 8.68629 6 12 6C15.3137 6 18 8.68629 18 12Z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </div>
    <input type="checkbox" id="theme-switch" class="switch-input" v-model="isDark" @change="applyTheme" />
    <div class="slider border-none"></div>
  </label>
</template>

<script setup>
import { onMounted, ref } from 'vue';

const isDark = ref(localStorage.getItem('theme') === 'dark');

const applyTheme = () => {
  if (isDark.value) {
    document.body.setAttribute('arco-theme', 'dark');
    localStorage.setItem('theme', 'dark');
  } else {
    document.body.removeAttribute('arco-theme');
    localStorage.setItem('theme', 'light');
  }
};

onMounted(() => {
  applyTheme();
});
</script>

<style scoped>
.custom-switch {
  font-size: 17px;
  position: relative;
  display: inline-block;
  width: 60px;
  height: 30px;
  cursor: pointer;
}

.custom-switch .switch-input {
  opacity: 0;
  width: 0;
  height: 0;
  position: absolute;
}

.custom-switch .slider {
  position: absolute;
  cursor: pointer;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background-color: #3a3a3a;
  transition: 0.4s;
  border-radius: 300px;
}

.custom-switch .slider:before {
  position: absolute;
  content: "";
  height: 24px;
  width: 24px;
  border-radius: 20px;
  left: 3px;
  bottom: 3px;
  z-index: 2;
  background-color: var(--dark);
  transition: 0.4s;
}

.custom-switch .sun svg {
  position: absolute;
  top: 6px;
  right: 6px;
  z-index: 1;
}

.custom-switch .moon svg {
  position: absolute;
  top: 5px;
  left: 5px;
  z-index: 1;
}

.custom-switch .switch-input:checked + .slider {
  background-color: #cecece;
}

.custom-switch .switch-input:focus + .slider {
  box-shadow: 0 0 1px #cecece;
}

.custom-switch .switch-input:checked + .slider:before {
  transform: translate(29px);
  background: var(--offwhite);
}
</style>
