# 工作台关系数据

业务页面统一查询 SQLite。需求与 Workspace 通过 workspaces.requirement_id 关联，版本与需求通过 version_requirements 关联。

workspace_repositories 保存 Workspace 实际挂载的仓库 ID、挂载名称、本地路径、Branch、From、模式和顺序。仓库 ID 使用外键引用 repositories。文件索引在同一事务中更新 Workspace 和挂载关系；重新索引不会清除需求绑定。

预期配置仍单独保存于 requirement_repositories，用于结构审查。effective_requirement_repositories 数据库视图统一展示口径：已绑定 Workspace 使用实际挂载；未绑定使用需求预期配置。需求数量、版本仓库/分支聚合、仓库反查需求均基于该视图。

版本历史审查保留不可变 JSON 快照。workspaces.snapshot_json 保留兼容记录，业务页面不再依赖它读取仓库关系。

升级数据库前自动生成 backups/before-migration-<时间戳>.sqlite。启动后的首次文件索引将已有 Workspace 挂载关系写入新表。

本地文件仍参与同步：repos.yaml 和 .code-workspace 由导入/索引适配器读取；创建 Workspace 通过 TypeScript 运行时调用 Git 并写入 JSON。查询阶段不再解析文件或按别名临时拼接关联。索引时优先按仓库路径识别，兼容使用别名匹配已有目录；未登记仓库会生成数据库记录。全局启动配置仍在 settings.json，本次没有把配置文件或 Git 文件存入数据库。
