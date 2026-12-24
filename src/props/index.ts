/**
 * 鱼台县城街道资产工厂 —— 统一出口
 *
 * 按领域拆分为三个模块，全部仅依赖 `three`，几何/纹理均为确定性程序化生成：
 *  - trees.ts          法桐（LOD0/LOD1）、西支河垂柳、城郊白杨
 *  - vehicles.ts       电瓶车、电动三轮车、轿车、面包车、TrafficController 动态车流
 *  - streetFurniture.ts 京式护栏、路灯、红绿灯、路名牌、石望柱护栏、公交亭、树池、配电箱、垃圾桶
 *
 * 所有工厂均面向 InstancedMesh：共享 BufferGeometry + 共享材质，按类型各 1 个 Draw Call。
 */
export * from './trees';
export * from './vehicles';
export * from './streetFurniture';
export * from './pedestrians';
export * from './propAssembler';
