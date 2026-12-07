<template>
  <div class="login-container">
    <div class="theme-switcher-wrapper">
      <ThemeSwitch />
    </div>

    <div class="container animate-fade-in">
      <form class="form" @submit.prevent="handleSubmit">
        <div class="form_front">
          <div class="form_details">Login</div>
          <input type="text" class="input" placeholder="Username" v-model.trim="form.username" required />
          <input type="password" class="input" placeholder="Password" v-model="form.password" required />
          <button class="btn" type="submit" :disabled="loading">
            {{ loading ? 'Logging in...' : 'Login' }}
          </button>
        </div>
      </form>
    </div>
  </div>
</template>

<script setup>
import { reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { Message } from '@arco-design/web-vue';
import ThemeSwitch from '../components/ThemeSwitch.vue';
import { apiRequest } from '../utils/request';

const router = useRouter();
const loading = ref(false);

const form = reactive({
  username: '',
  password: ''
});

const handleSubmit = async () => {
  if (!form.username || !form.password) {
    Message.warning('请填写完整的账号和密码');
    return;
  }

  loading.value = true;
  try {
    const data = await apiRequest('/api/admin/login', {
      method: 'POST',
      body: form,
      auth: false
    });
    localStorage.setItem('admin_token', data.token);
    Message.success('登录成功，欢迎回来！');
    router.push('/dashboard/overview');
  } catch (err) {
    Message.error(err.message || '用户名或密码错误');
  } finally {
    loading.value = false;
  }
};
</script>

<style scoped>
.login-container {
  width: 100vw;
  height: 100vh;
  display: flex;
  justify-content: center;
  align-items: center;
  overflow: hidden;
  background-color: #212121;
  transition: background-color 0.3s ease;
  position: relative;
}

body:not([arco-theme='dark']) .login-container {
  background-color: #f4f7f6;
}

.theme-switcher-wrapper {
  position: absolute;
  top: 24px;
  right: 24px;
  z-index: 100;
}

.container {
  display: flex;
  justify-content: center;
  align-items: center;
  position: relative;
  z-index: 10;
  width: 440px;
  height: 380px;
}

.form {
  width: 100%;
  height: 100%;
  position: relative;
}

.form .form_front {
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  gap: 20px;
  position: absolute;
  width: 100%;
  height: 100%;
  box-sizing: border-box;
  padding: 40px 45px;
  border-radius: 15px;
  background-color: #212121;
  box-shadow: inset 2px 2px 10px rgba(0, 0, 0, 1),
    inset -1px -1px 5px rgba(255, 255, 255, 0.6);
  transition: background-color 0.3s, box-shadow 0.3s;
}

body:not([arco-theme='dark']) .form .form_front {
  background-color: #f4f7f6;
  box-shadow: inset 2px 2px 10px rgba(0, 0, 0, 0.1),
    inset -1px -1px 5px rgba(255, 255, 255, 0.9),
    0 10px 30px rgba(0, 0, 0, 0.05);
}

.form_details {
  font-size: 25px;
  font-weight: 600;
  padding-bottom: 10px;
  color: white;
  transition: color 0.3s;
}

body:not([arco-theme='dark']) .form_details {
  color: #212121;
}

.input {
  width: 280px;
  min-height: 45px;
  color: #fff;
  outline: none;
  transition: 0.35s;
  padding: 0 12px;
  box-sizing: border-box;
  background-color: #212121;
  border-radius: 6px;
  border: 2px solid #212121;
  box-shadow: 6px 6px 10px rgba(0, 0, 0, 1),
    1px 1px 10px rgba(255, 255, 255, 0.6);
}

body:not([arco-theme='dark']) .input {
  color: #212121;
  background-color: #f4f7f6;
  border: 2px solid #cecece;
  box-shadow: 6px 6px 10px rgba(0, 0, 0, 0.05),
    1px 1px 10px rgba(255, 255, 255, 0.9);
}

.input::placeholder {
  color: #999;
}

.input:focus::placeholder {
  transition: 0.3s;
  opacity: 0;
}

.input:focus {
  transform: scale(1.05);
  box-shadow: 6px 6px 10px rgba(0, 0, 0, 1),
    1px 1px 10px rgba(255, 255, 255, 0.6),
    inset 2px 2px 10px rgba(0, 0, 0, 1),
    inset -1px -1px 5px rgba(255, 255, 255, 0.6);
}

body:not([arco-theme='dark']) .input:focus {
  box-shadow: 6px 6px 10px rgba(0, 0, 0, 0.05),
    1px 1px 10px rgba(255, 255, 255, 0.9),
    inset 2px 2px 10px rgba(0, 0, 0, 0.08),
    inset -1px -1px 5px rgba(255, 255, 255, 0.9);
  border-color: #212121;
}

.btn {
  padding: 10px 35px;
  cursor: pointer;
  background-color: #212121;
  border-radius: 6px;
  border: 2px solid #212121;
  box-shadow: 6px 6px 10px rgba(0, 0, 0, 1),
    1px 1px 10px rgba(255, 255, 255, 0.6);
  color: #fff;
  font-size: 15px;
  font-weight: bold;
  transition: 0.35s;
  width: 280px;
  box-sizing: border-box;
}

.btn:disabled {
  opacity: 0.7;
  cursor: not-allowed;
}

body:not([arco-theme='dark']) .btn {
  background-color: #212121;
  color: #fff;
  border: 2px solid #212121;
  box-shadow: 6px 6px 10px rgba(0, 0, 0, 0.1),
    1px 1px 10px rgba(255, 255, 255, 0.9);
}

.btn:hover:not(:disabled) {
  transform: scale(1.05);
}

.animate-fade-in {
  animation: fadeIn 0.8s cubic-bezier(0.16, 1, 0.3, 1) forwards;
}

@keyframes fadeIn {
  from {
    opacity: 0;
    transform: translateY(30px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
</style>
