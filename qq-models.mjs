const labels = { minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高' };
const list = lines => lines.map((line, i) => (i + 1) + '. ' + line).join('\n');

export function qqModelMenu(models, now = Date.now) {
  if (!Array.isArray(models) || models.length > 20 || models.some(model =>
    !model || typeof model.id !== 'string' || !/^[\w.-]{1,64}$/.test(model.id) || model.id.startsWith('-') ||
    !Array.isArray(model.efforts) || !model.efforts.length || model.efforts.some(e => !Object.hasOwn(labels, e)))) throw Error('QQ model configuration');
  const menus = new Map();
  return {
    allowed(route) {
      return models.some(model => model.id === route?.model && model.efforts.includes(route.effort)) ? route : undefined;
    },
    pick(owner, topic, text) {
      let menu = menus.get(owner);
      if (menu && (menu.topic !== topic || menu.expiry <= now())) { menus.delete(owner); menu = null; }
      if (text === '取消选模') { menus.delete(owner); return { text: '选模已取消。' }; }
      const command = /^(?:选模|模型|切换模型)(?:\s+(\d{1,2})(?:\s+(\d{1,2}))?)?$/.exec(text);
      if (!command && (!menu || !/^\d{1,2}$/.test(text))) return;
      if (command) {
        if (!models.length) return { text: '本机未配置可选模型。' };
        menu = { topic, expiry: now() + 600000, model: null };
        menus.set(owner, menu);
        if (!command[1]) return { text: '回复模型编号\n' + list(models.map(model => model.id)) };
      }
      const choice = Number(command ? command[1] : text);
      const model = menu.model || models[choice - 1];
      if (!model) return { text: '模型编号超出范围。' };
      if (!menu.model && !command?.[2]) {
        menu.model = model;
        return { text: '回复思考深度编号\n' + list(model.efforts.map(e => labels[e])) };
      }
      const effort = model.efforts[Number(command?.[2] || choice) - 1];
      if (!effort) return { text: '档位编号超出范围。' };
      menus.delete(owner);
      return { route: { model: model.id, effort }, text: '已新建话题 · ' + model.id + ' · ' + labels[effort] };
    }
  };
}
