# Live2D · 自备桌宠角色

The built-in Orb works without Live2D. To add a model, obtain Cubism Core for Web and character assets under their respective licenses. Neither the runtime nor the official characters are included. See [third-party notices](../THIRD-PARTY.md).

内置 Orb 无需 Live2D。请按各自许可取得 Web 运行时与角色素材。以下路径相对于 `apps/admin-web/public/pet/`。

1. **Runtime / 运行时** — Place Cubism Core for Web at `vendor/live2dcubismcore.min.js`. 将 Web 版脚本放入此路径。
2. **Assets / 素材** — Copy the model and its textures, motions and other files into `role-packages/my-character/live2d/`. 保留模型引用的相对路径。
3. **Manifest / 清单** — Save the following as `role-packages/my-character/manifest.json`. Add the same object to the `roles` array in [index.json](../apps/admin-web/public/pet/role-packages/index.json). 将同一对象加入角色列表，文件名与实际模型保持一致。

```json
{
  "id": "my-character",
  "name": "My Character",
  "version": "1.0.0",
  "renderer": "live2d",
  "live2d": { "model": "live2d/my-character.model3.json", "scale": 1 }
}
```

Open `/pet` and select the character from the menu. Check [manifest validation](../apps/admin-web/src/pet/roles.ts) if it is missing.

打开 `/pet` 预览，在菜单切换角色。打包前核对运行时和素材的再分发许可。另见[桌宠窗口](desktop-pet.md)。
