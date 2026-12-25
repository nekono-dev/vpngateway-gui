// 責務: 経路のデバイス（入口の準備・一覧・ログイン操作・削除）の HTTP API。業務の判断はデバイスサービスに委ね、ここではサービスの失敗の理由を HTTP の状態へ変える。ログイン操作の応答は `/v1/session` と同じ形。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyReply } from "fastify";
import { Type } from "@sinclair/typebox";
import { CommandExecutionError } from "../errors.js";
import { DeviceError, type DeviceErrorCode, type DeviceService } from "../multihop/device-service.js";
import { ChainDeviceLocationSchema, ChainDeviceParamsSchema, ChainDevicePrepareSchema, ChainDeviceRemovedSchema, ChainDeviceSchema, type ChainDevice } from "../schemas/connection-chain-devices.js";
import { SessionLoginBodySchema, SessionResponseSchema, SessionStateSchema } from "../schemas/session.js";
import { Nullable } from "../lib/typebox-nullable.js";
import { ErrorResponseSchema } from "../schemas/connection.js";
import { sessionStateOf } from "./session.js";
import type { DeviceRecord } from "../multihop/device-registry.js";

// 失敗の理由ごとの HTTP の状態。
const statusOf: Record<DeviceErrorCode, 400 | 404 | 409 | 502> = {
  invalid: 400,
  not_found: 404,
  exit: 409,
  in_use: 409,
  host_not_prepared: 502,
  logout_failed: 502,
  remove_failed: 502,
};

// デバイス・サービスの失敗は理由の code と状態にして返す。それ以外の例外は上へ投げ、全体のエラーハンドラに任せる。
// CLI の失敗は、出力（認可 URL・トークンを含み得る）を応答に出さず、終了コードだけを返す。
function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof CommandExecutionError) return reply.code(422).send({ error: "command_failed", exitCode: error.exitCode });
  if (!(error instanceof DeviceError)) throw error;
  return reply.code(statusOf[error.code]).send({ error: error.code, message: error.message });
}

// 応答に出すデバイスの項目（ベンダーの識別の値は含めない）。
function viewOf(device: DeviceRecord): ChainDevice {
  return { deviceId: device.deviceId, provider: device.provider, role: device.role, hopId: device.hopId };
}

const errorResponses = {
  400: ErrorResponseSchema,
  404: ErrorResponseSchema,
  409: ErrorResponseSchema,
  422: ErrorResponseSchema,
  502: ErrorResponseSchema,
};

// ログイン・ログアウトの操作は、`/v1/session` と同じく 501・504 も返し得る。
const sessionOperationErrors = { ...errorResponses, 501: ErrorResponseSchema, 504: ErrorResponseSchema };

export const registerConnectionChainDeviceRoute: FastifyPluginAsyncTypebox<{ devices: DeviceService }> = async (fastify, options) => {
  const { devices } = options;

  fastify.get(
    "/v1/connection/chain/devices",
    { schema: { response: { 200: Type.Array(ChainDeviceSchema), 502: ErrorResponseSchema } } },
    async () => (await devices.listDevices()).map(viewOf),
  );

  fastify.post(
    "/v1/connection/chain/devices",
    {
      schema: {
        body: ChainDevicePrepareSchema,
        response: { 200: ChainDeviceSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      try {
        const result = await devices.prepareHop(request.body);
        if (result.status === "host_not_prepared") {
          return reply.code(502).send({ error: "host_not_prepared", message: result.guidance });
        }
        return viewOf(result.device);
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  fastify.get(
    "/v1/connection/chain/devices/:deviceId/locations",
    { schema: { params: ChainDeviceParamsSchema, response: { 200: Type.Array(ChainDeviceLocationSchema), 403: ErrorResponseSchema, ...sessionOperationErrors } } },
    async (request, reply) => {
      try {
        return (await devices.locations(request.params.deviceId)).map(({ locationId, country, countryName, city, values }) => ({
          id: locationId,
          country: country ?? "",
          countryName: countryName ?? country ?? locationId,
          ...(city === undefined ? {} : { city }),
          ...(values.ping === undefined ? {} : { pingMs: values.ping }),
        }));
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  fastify.get(
    "/v1/connection/chain/devices/:deviceId/session",
    {
      schema: {
        params: ChainDeviceParamsSchema,
        response: { 200: SessionStateSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      try {
        const { provider, info } = await devices.sessionStatus(request.params.deviceId);
        return sessionStateOf(provider, info);
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  fastify.post(
    "/v1/connection/chain/devices/:deviceId/session",
    {
      schema: {
        params: ChainDeviceParamsSchema,
        body: Nullable(SessionLoginBodySchema),
        response: { 200: SessionResponseSchema, ...sessionOperationErrors },
      },
    },
    async (request, reply) => {
      try {
        return await devices.login(request.params.deviceId, request.body);
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  fastify.delete(
    "/v1/connection/chain/devices/:deviceId/session",
    {
      schema: {
        params: ChainDeviceParamsSchema,
        response: { 200: SessionResponseSchema, ...sessionOperationErrors },
      },
    },
    async (request, reply) => {
      try {
        return await devices.logout(request.params.deviceId);
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  fastify.delete(
    "/v1/connection/chain/devices/:deviceId",
    {
      schema: {
        params: ChainDeviceParamsSchema,
        response: { 200: ChainDeviceRemovedSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      try {
        await devices.removeDevice(request.params.deviceId);
        return { deviceId: request.params.deviceId };
      } catch (error) {
        return fail(reply, error);
      }
    },
  );
};
