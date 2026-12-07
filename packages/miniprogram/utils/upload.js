/**
 * 统一封装头像上传至后端 Cloudflare R2
 */
function uploadAvatarFile(app, filePath) {
  return new Promise((resolve, reject) => {
    if (!filePath) {
      reject(new Error('未选择头像文件'));
      return;
    }

    wx.showLoading({ title: '上传头像中...', mask: true });
    wx.uploadFile({
      url: `${app.globalData.apiUrl}/api/upload`,
      filePath: filePath,
      name: 'file',
      header: {
        Authorization: `Bearer ${app.globalData.token}`
      },
      success: (res) => {
        wx.hideLoading();
        if (res.statusCode === 403) {
          let msg = '您的账号已被管理员封禁，无法使用系统服务';
          try {
            const parsed = JSON.parse(res.data);
            if (parsed && parsed.message) msg = parsed.message;
          } catch (e) {}
          app.handleBannedState(msg);
          reject(new Error(msg));
          return;
        }
        try {
          const apiRes = JSON.parse(res.data);
          if (apiRes.code === 0 && apiRes.data && apiRes.data.avatarUrl) {
            resolve(apiRes.data.avatarUrl);
          } else {
            const errMsg = apiRes.message || '头像保存失败';
            wx.showToast({ title: errMsg, icon: 'none' });
            reject(new Error(errMsg));
          }
        } catch (err) {
          wx.showToast({ title: '解析上传数据失败', icon: 'none' });
          reject(err);
        }
      },
      fail: (err) => {
        wx.hideLoading();
        wx.showToast({ title: '网络上传失败，请检查网络', icon: 'none' });
        reject(err);
      }
    });
  });
}

module.exports = {
  uploadAvatarFile
};
