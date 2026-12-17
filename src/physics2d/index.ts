export { World2D, Body2D, RayHit2D, type BodyVector2D, type ContactHit2D, type BodyDef2D, type ColliderDef2D, type Filter2D, type QueryFilter2D,
  type AabbQueryOptions2D, type PointQueryOptions2D, type RayCastOptions2D, type WorldOptions2D, type WorldStats2D } from './world.ts';
export { debugDraw2D } from './debug-draw.ts';
export { MAX_POLYGON_VERTICES_2D, circleShape2D, boxShape2D, convexShape2D,
  type CircleShape2D, type Mass2D, type PolygonShape2D, type Shape2D } from './shapes.ts';
export { CONTACT_BEGIN_2D, CONTACT_END_2D, SENSOR_ENTER_2D, SENSOR_EXIT_2D, type Events2D } from './contacts.ts';
