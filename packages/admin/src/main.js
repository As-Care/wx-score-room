import { createApp } from 'vue';
import '@arco-design/web-vue/es/message/style/css.js';
import App from './App.vue';
import router from './router';
import './style.css';

const app = createApp(App);
app.use(router);
app.mount('#app');
