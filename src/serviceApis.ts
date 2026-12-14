/**
 * The generated client's per-tag API classes, held together.
 *
 * The contract tags every operation, so the generator emits one class per tag
 * instead of a single `DefaultApi`. The client and every collection handle
 * share the same four instances, built over one `Configuration`.
 */

import { CollectionsApi, ServiceApi, UsersApi, VectorsApi } from "./apis";
import type { Configuration } from "./runtime";

export interface ServiceApis {
	collections: CollectionsApi;
	vectors: VectorsApi;
	users: UsersApi;
	service: ServiceApi;
}

export function createServiceApis(config: Configuration): ServiceApis {
	return {
		collections: new CollectionsApi(config),
		vectors: new VectorsApi(config),
		users: new UsersApi(config),
		service: new ServiceApi(config),
	};
}
