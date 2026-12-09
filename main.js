// ==UserScript==
// @name         GeoFS Raymarched Clouds(Geofs Cloud Rework)
// @version      1.2.0
// @description  World-space volumetric cloud raymarch for GeoFS.
// @match        https://www.geo-fs.com/*
// @match        https://geo-fs.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
    "use strict";

    const STORAGE_KEY = "geofs-raymarched-clouds-settings-v5";
    const LEGACY_STORAGE_KEY = "geofs-raymarched-clouds-settings-v4";
    const OLDER_STORAGE_KEY = "geofs-raymarched-clouds-settings-v3";
    const OLDEST_STORAGE_KEY = "geofs-raymarched-clouds-settings-v2";
    const STAGE_NAME = "geofs-raymarched-clouds-world-raymarch";
    const DEFAULTS = {
        enabled: true,
        coverage: 0.62,
        density: 0.82,
        baseAltitude: 1800,
        layerThickness: 6500,
        quality: 32,
        rainIntensity: 0,
        cloudType: "mixed"
    };

    const fragmentShader = `
        uniform sampler2D colorTexture;
        uniform sampler2D depthTexture;
        uniform sampler2D u_weatherTexture;
        uniform float u_planetRadius;
        uniform vec3 u_ellipsoidRadii;
        uniform float u_cloudBase;
        uniform float u_cloudThickness;
        uniform float u_coverage;
        uniform float u_density;
        uniform float u_steps;
        uniform float u_type;
        uniform float u_time;
        uniform float u_weatherMapEnabled;
        uniform float u_rainIntensity;
        uniform vec3 u_wind;
        varying vec2 v_textureCoordinates;

        float hash31(vec3 p) {
            p = fract(p * 0.1031);
            p += dot(p, p.yzx + 33.33);
            return fract((p.x + p.y) * p.z);
        }

        float noise3(vec3 p) {
            vec3 cell = floor(p);
            vec3 f = fract(p);
            f = f * f * (3.0 - 2.0 * f);

            float a = hash31(cell);
            float b = hash31(cell + vec3(1.0, 0.0, 0.0));
            float c = hash31(cell + vec3(0.0, 1.0, 0.0));
            float d = hash31(cell + vec3(1.0, 1.0, 0.0));
            float e = hash31(cell + vec3(0.0, 0.0, 1.0));
            float f1 = hash31(cell + vec3(1.0, 0.0, 1.0));
            float g = hash31(cell + vec3(0.0, 1.0, 1.0));
            float h = hash31(cell + vec3(1.0, 1.0, 1.0));

            float lower = mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
            float upper = mix(mix(e, f1, f.x), mix(g, h, f.x), f.y);
            return mix(lower, upper, f.z);
        }

        float fbm(vec3 p) {
            float value = 0.0;
            float amplitude = 0.5;
            for (int octave = 0; octave < 3; ++octave) {
                value += noise3(p) * amplitude;
                p = p * 2.03 + vec3(17.1, 9.2, 13.7);
                amplitude *= 0.5;
            }
            return value * 0.857142857;
        }

        float worley3(vec3 p) {
            vec3 cell = floor(p);
            vec3 local = fract(p);
            float nearestDistance = 1.0e6;
            for (int z = -1; z <= 1; ++z) {
                for (int y = -1; y <= 1; ++y) {
                    for (int x = -1; x <= 1; ++x) {
                        vec3 neighbor = vec3(float(x), float(y), float(z));
                        vec3 featureCell = cell + neighbor;
                        float featureSeed = hash31(
                            featureCell + vec3(17.1, 3.7, 9.2)
                        );
                        vec3 feature = fract(
                            featureSeed * vec3(1.0, 1.2154, 1.3719)
                            + vec3(0.17, 0.43, 0.71)
                        );
                        vec3 delta = neighbor + feature - local;
                        nearestDistance = min(nearestDistance, dot(delta, delta));
                    }
                }
            }
            return sqrt(nearestDistance);
        }

        float ellipsoidHeight(vec3 worldPosition) {
            return (length(worldPosition / u_ellipsoidRadii) - 1.0) * u_planetRadius;
        }

        vec2 intersectEllipsoid(vec3 origin, vec3 direction, float altitude) {
            vec3 shellRadii = u_ellipsoidRadii + vec3(altitude);
            vec3 scaledOrigin = origin / shellRadii;
            vec3 scaledDirection = direction / shellRadii;
            float a = dot(scaledDirection, scaledDirection);
            float b = dot(scaledOrigin, scaledDirection);
            float c = dot(scaledOrigin, scaledOrigin) - 1.0;
            float discriminant = b * b - a * c;
            if (discriminant < 0.0) return vec2(-1.0);
            float root = sqrt(discriminant);
            return vec2((-b - root) / a, (-b + root) / a);
        }

        float thermalCumulusDensity(vec3 worldPosition, float heightRatio,
                                    float moisture, float boundaryFade) {
            const float thermalSpacing = 7200.0;
            vec3 geodeticUp = normalize(
                worldPosition / (u_ellipsoidRadii * u_ellipsoidRadii)
            );
            float latitude = asin(clamp(geodeticUp.z, -1.0, 1.0));
            float longitude = atan(worldPosition.y, worldPosition.x);
            float circumference = 6.2831853 * u_planetRadius
                                * max(cos(latitude), 0.15);
            float cellCountEast = max(floor(circumference / thermalSpacing), 1.0);
            float cellSpacingEast = circumference / cellCountEast;
            float eastPosition = mod(
                longitude * u_planetRadius * max(cos(latitude), 0.15)
                    + circumference * 0.5
                    - u_wind.x * u_time,
                circumference
            );
            float northPosition = (latitude + 1.5707963) * u_planetRadius
                                - u_wind.y * u_time;
            vec2 gridPosition = vec2(
                eastPosition / cellSpacingEast,
                northPosition / thermalSpacing
            );
            vec2 baseCell = floor(gridPosition);
            float heightAboveBase = max(heightRatio, 0.0) * u_cloudThickness;
            float relativeHumidity = smoothstep(0.16, 0.78, moisture);
            float parcelTemperatureExcess = 0.0007 * heightAboveBase;
            float entrainmentCooling = 0.00018 * heightAboveBase
                                    * (1.0 - relativeHumidity);
            float parcelBuoyancy = clamp(
                (parcelTemperatureExcess - entrainmentCooling) / 3.0,
                0.0,
                1.0
            );
            float edgeTurbulence = noise3(worldPosition * 0.0007);
            float density = 0.0;

            for (int northCell = -1; northCell <= 1; ++northCell) {
                for (int eastCell = -1; eastCell <= 1; ++eastCell) {
                    vec2 cell = baseCell + vec2(float(eastCell), float(northCell));
                    vec2 wrappedCell = vec2(mod(cell.x, cellCountEast), cell.y);
                    float seedEast = hash31(vec3(wrappedCell, 17.17));
                    float seedNorth = hash31(vec3(wrappedCell, 43.31));
                    float seedEnergy = mix(
                        0.55,
                        1.0,
                        fract(seedEast * 0.75487766 + seedNorth * 0.56984029)
                    );
                    float moistureActivity = smoothstep(0.18, 0.72, moisture);
                    float seedActivation = smoothstep(
                        1.0 - moisture * 0.55,
                        0.98,
                        seedEnergy
                    );
                    float thermalActivity = moistureActivity * seedActivation;
                    float plumeTop = mix(
                        0.82,
                        1.9,
                        seedEnergy * (0.55 + relativeHumidity * 0.45)
                    );
                    float plumeHeight = heightRatio / plumeTop;
                    if (thermalActivity > 0.001
                        && plumeHeight > 0.0
                        && plumeHeight < 1.0) {
                        float seedEastPosition = mod(
                            (cell.x + mix(0.2, 0.8, seedEast)) * cellSpacingEast,
                            circumference
                        );
                        float seedNorthPosition = (cell.y
                            + mix(0.2, 0.8, seedNorth)) * thermalSpacing;
                        float riseTime = heightAboveBase
                            / max(mix(4.5, 8.0, seedEnergy), 1.0);
                        vec2 plumeShear = u_wind.xy * riseTime * 0.22
                                        * plumeHeight;
                        float eddyPhase = dot(wrappedCell, vec2(0.73, 1.17))
                                        + u_time * 0.025;
                        vec2 plumeEddy = vec2(
                            sin(eddyPhase + plumeHeight * 4.2),
                            cos(eddyPhase * 0.83 - plumeHeight * 3.6)
                        ) * thermalSpacing * 0.035 * plumeHeight;
                        float eastDistance = mod(
                            eastPosition - seedEastPosition - plumeShear.x
                                - plumeEddy.x + circumference * 0.5,
                            circumference
                        ) - circumference * 0.5;
                        float northDistance = northPosition - seedNorthPosition
                                            - plumeShear.y - plumeEddy.y;
                        float radialDistance = length(vec2(eastDistance, northDistance));
                        float plumeRadius = thermalSpacing
                            * mix(0.22, 0.43, smoothstep(0.04, 0.82, plumeHeight))
                            * (1.0 + (edgeTurbulence - 0.5) * 0.2);
                        float billowNoise = noise3(
                            worldPosition * 0.0011
                            + vec3(seedEast * 9.0, seedNorth * 9.0, plumeHeight * 3.0)
                        );
                        float radialShape = radialDistance / max(plumeRadius, 1.0)
                                          + (billowNoise - 0.5) * 0.22;
                        float radialDensity = 1.0 - smoothstep(0.48, 1.18, radialShape);
                        float condensation = smoothstep(0.015, 0.16, plumeHeight)
                            * (1.0 - smoothstep(0.78, 1.0, plumeHeight))
                            * relativeHumidity;
                        float buoyantCore = (0.38 + parcelBuoyancy * 0.9)
                            * exp(-plumeHeight * 0.28);
                        float plumeDensity = radialDensity * condensation
                            * buoyantCore * thermalActivity * seedEnergy;
                        density += plumeDensity;
                    }
                }
            }

            return clamp(density * boundaryFade * u_density * 1.35, 0.0, 1.0);
        }

        float cloudDensityAt(vec3 worldPosition) {
            float height = ellipsoidHeight(worldPosition);
            float heightRatio = (height - u_cloudBase) / max(u_cloudThickness, 1.0);
            float convectiveLayer = (u_type < 1.5 || u_type >= 3.5) ? 1.0 : 0.0;
            float maximumHeightRatio = mix(1.08, 2.08, convectiveLayer);
            if (heightRatio <= -0.08 || heightRatio >= maximumHeightRatio) return 0.0;
            float profileHeight = clamp((heightRatio + 0.08) / 1.16, 0.0, 1.0);
            float boundaryFade = smoothstep(-0.08, 0.02, heightRatio)
                               * (1.0 - smoothstep(maximumHeightRatio - 0.08,
                                                  maximumHeightRatio,
                                                  heightRatio));

            vec2 weatherUv = czm_ellipsoidWgs84TextureCoordinates(normalize(worldPosition));
            float mapSample = texture2D(u_weatherTexture, weatherUv).r;
            float mapCoverage = smoothstep(0.18, 0.82, mapSample);
            float moisture = mix(u_coverage, mapCoverage,
                                 u_weatherMapEnabled * 0.65);
            if (u_type >= 5.5) {
                return thermalCumulusDensity(
                    worldPosition,
                    heightRatio,
                    moisture,
                    boundaryFade
                );
            }
            vec3 worldP = worldPosition * 0.002;
            vec3 p = worldP + u_wind * (u_time * 0.002)
                   * mix(0.7, 1.3, profileHeight);
            vec3 vortexFlow = vec3(
                sin(p.y * 0.028 + u_time * 0.055) - sin(p.z * 0.019 - u_time * 0.04),
                sin(p.z * 0.024 - u_time * 0.047) - sin(p.x * 0.021 + u_time * 0.05),
                sin(p.x * 0.026 + u_time * 0.04) - sin(p.y * 0.022 - u_time * 0.05)
            );
            p += vortexFlow * 1.6;
            float weather = fbm(p * 0.025);
            float regionalWeather = mix(weather, mapCoverage,
                                        u_weatherMapEnabled * 0.65);
            vec3 windDirection = normalize(u_wind);
            vec3 windShearedP = p
                              - windDirection * dot(p, windDirection) * 0.22
                              + windDirection * (profileHeight * 0.9);
            vec3 warpedP = windShearedP
                         + (regionalWeather - 0.5) * vec3(4.0, -3.0, 2.0);
            float shape = fbm(warpedP * 0.18);
            float detail = noise3(warpedP * 0.68);
            float fineDetail = 0.0;
            float cellularBillows = 0.0;
            if (u_type < 0.5 || u_type >= 3.5) {
                if (u_type >= 3.5) {
                    fineDetail = noise3(warpedP * 1.45);
                }
                float cellDistance = worley3(
                    warpedP * vec3(0.44, 0.44, 0.27)
                );
                cellularBillows = 1.0 - smoothstep(0.15, 0.8, cellDistance);
            }
            float family = 0.5;
            if (u_type < 0.5) {
                family = noise3(p * 0.05);
            }
            float topVariation = noise3(p * 0.035);
            float convectiveTop = mix(0.9, 1.85, topVariation);
            float stormTop = mix(1.05, 1.95, noise3(p * 0.028 + vec3(13.7)));
            float stratusCenter = 0.17 + (topVariation - 0.5) * 0.12;
            float cirrusCenter = 0.72 + (topVariation - 0.5) * 0.3;

            float stratusProfile = 1.0 - smoothstep(0.10, 0.34, abs(profileHeight - stratusCenter));
            float cumulusProfile = smoothstep(0.02, 0.13, heightRatio)
                                 * (1.0 - smoothstep(convectiveTop - 0.13,
                                                     convectiveTop + 0.07,
                                                     heightRatio));
            float toweringProfile = smoothstep(0.015, 0.15, heightRatio)
                                  * (1.0 - smoothstep(convectiveTop - 0.12,
                                                      convectiveTop + 0.08,
                                                      heightRatio));
            float cirrusProfile = 1.0 - smoothstep(0.04, 0.22, abs(profileHeight - cirrusCenter));
            float stormProfile = smoothstep(0.02, 0.2, heightRatio)
                               * (1.0 - smoothstep(stormTop - 0.12,
                                                   stormTop + 0.06,
                                                   heightRatio));
            float profile;
            float cloudShape = shape + (regionalWeather - 0.5) * 0.28;
            float formationErosion = 0.0;
            float formationThresholdOffset = 0.0;
            float erosionScale = 1.0;

            if (u_type < 0.5) {
                float lowCloud = stratusProfile * (1.0 - smoothstep(0.35, 0.72, family));
                float fairWeather = cumulusProfile * smoothstep(0.22, 0.58, family);
                float convection = stormProfile * smoothstep(0.76, 0.94, family);
                profile = max(lowCloud, max(fairWeather, convection));
                cloudShape += (cellularBillows - 0.5) * 0.12;
            } else if (u_type < 1.5) {
                profile = cumulusProfile;
                cloudShape = shape * 0.68 + weather * 0.32;
            } else if (u_type < 2.5) {
                profile = stratusProfile;
                cloudShape = weather * 0.62 + detail * 0.38;
            } else if (u_type < 3.5) {
                profile = cirrusProfile;
                float fiber = noise3(vec3(warpedP.x * 0.08, warpedP.y * 0.08, warpedP.z * 0.42));
                cloudShape = weather * 0.25 + fiber * 0.75;
            } else if (u_type < 4.5) {
                profile = stormProfile;
                cloudShape = weather * 0.52 + shape * 0.40
                           + (cellularBillows - 0.5) * 0.16;
            } else {
                profile = toweringProfile;
                float broadBillows = 1.0 - abs(
                    noise3(warpedP * vec3(0.62, 0.62, 0.30)) * 2.0 - 1.0
                );
                float smallBillows = 1.0 - abs(
                    noise3(warpedP * vec3(1.35, 1.35, 0.58)) * 2.0 - 1.0
                );
                cloudShape = shape * 0.9
                           + (regionalWeather - 0.5) * 0.62
                           + (broadBillows - 0.5) * 0.22
                           + (smallBillows - 0.5) * 0.08
                           + (cellularBillows - 0.5) * 0.14;
                formationErosion = (1.0 - smallBillows) * 0.02;
                formationThresholdOffset = -0.08;
                erosionScale = 0.55;
            }

            float threshold = mix(0.78, 0.32, u_coverage)
                            + (0.5 - regionalWeather) * 0.12
                            + formationThresholdOffset;
            float body = smoothstep(threshold, threshold + 0.24, cloudShape);
            float topErosion = smoothstep(0.25, 0.95, profileHeight);
            float erosion = detail * mix(0.035, 0.16, topErosion) * erosionScale
                          + fineDetail * mix(0.01, 0.055, topErosion)
                          + formationErosion;
            return clamp((body - erosion) * profile * boundaryFade * u_density * 1.6,
                         0.0,
                         1.0);
        }

        float cloudLightTransmittance(vec3 worldPosition, vec3 sunDirection) {
            const float lightStepLength = 1300.0;
            float opticalDepth = 0.0;
            for (int i = 0; i < 2; ++i) {
                vec3 lightPosition = worldPosition + sunDirection
                    * (250.0 + (float(i) + 0.5) * lightStepLength);
                opticalDepth += cloudDensityAt(lightPosition)
                              * lightStepLength * 0.00055;
            }
            return exp(-opticalDepth);
        }

        float phaseHenyeyGreenstein(float cosineAngle, float g) {
            float denominator = max(0.02, 1.0 + g * g - 2.0 * g * cosineAngle);
            return (1.0 - g * g) / (12.5663706 * pow(denominator, 1.5));
        }

        float rainDensityAt(vec3 worldPosition) {
            vec3 rainPosition = vec3(
                worldPosition.x - u_wind.x * u_time,
                worldPosition.y - u_wind.y * u_time,
                ellipsoidHeight(worldPosition) + u_time * 20.0
            );
            float shaftNoise = noise3(rainPosition * vec3(0.0002, 0.0002, 0.000025));
            vec2 weatherUv = czm_ellipsoidWgs84TextureCoordinates(normalize(worldPosition));
            float mapCoverage = smoothstep(
                0.18,
                0.82,
                texture2D(u_weatherTexture, weatherUv).r
            );
            float proceduralCoverage = smoothstep(0.48, 0.68, shaftNoise);
            float cloudCoverage = mix(proceduralCoverage, mapCoverage,
                                      u_weatherMapEnabled * 0.45);
            return smoothstep(0.68, 0.82, shaftNoise) * cloudCoverage;
        }

        void main() {
            vec4 sceneColor = texture2D(colorTexture, v_textureCoordinates);
            float packedDepth = clamp(
                czm_unpackDepth(texture2D(depthTexture, v_textureCoordinates)),
                0.0,
                1.0
            );
            vec4 rayPositionEC = czm_windowToEyeCoordinates(gl_FragCoord.xy, 0.5);
            vec3 rayDirection = normalize(czm_inverseViewRotation * rayPositionEC.xyz);
            vec3 rayOrigin = czm_viewerPositionWC;
            float maxDistance = 250000.0;
            bool hasScenePosition = packedDepth < 0.999999;
            vec3 scenePositionWC = vec3(0.0);
            if (hasScenePosition) {
                vec4 positionEC = czm_windowToEyeCoordinates(gl_FragCoord.xy, packedDepth);
                vec3 positionEye = positionEC.xyz / max(positionEC.w, 0.000001);
                maxDistance = min(length(positionEye), 250000.0);
                vec4 positionWC = czm_inverseView * positionEC;
                scenePositionWC = positionWC.xyz / max(positionWC.w, 0.000001);
            }

            float cameraHeight = ellipsoidHeight(rayOrigin);
            float convectiveLayer = (u_type < 1.5 || u_type >= 3.5) ? 1.0 : 0.0;
            float cloudFadeMargin = u_cloudThickness * 0.08;
            float cloudBottom = max(u_cloudBase - cloudFadeMargin, 0.0);
            float cloudTop = u_cloudBase
                           + u_cloudThickness * mix(1.0, 2.08, convectiveLayer)
                           + cloudFadeMargin;
            vec3 sunDirection = normalize(czm_sunPositionWC);

            if (hasScenePosition) {
                float surfaceHeight = ellipsoidHeight(scenePositionWC);
                vec3 surfaceNormal = normalize(
                    scenePositionWC / (u_ellipsoidRadii * u_ellipsoidRadii)
                );
                if (surfaceHeight < u_cloudBase
                    && dot(surfaceNormal, sunDirection) > 0.01) {
                    vec2 innerHit = intersectEllipsoid(
                        scenePositionWC,
                        sunDirection,
                        cloudBottom
                    );
                    vec2 outerHit = intersectEllipsoid(
                        scenePositionWC,
                        sunDirection,
                        cloudTop
                    );
                    float shadowStart;
                    float shadowEnd;
                    if (surfaceHeight < cloudBottom - 1.0) {
                        shadowStart = max(outerHit.x, 0.0);
                        shadowEnd = innerHit.x;
                    } else {
                        shadowStart = 0.0;
                        shadowEnd = outerHit.y;
                    }
                    if (outerHit.y > 0.0 && shadowEnd > shadowStart) {
                        float shadowStep = (shadowEnd - shadowStart) / 4.0;
                        float cloudOpticalDepth = 0.0;
                        for (int i = 0; i < 4; ++i) {
                            vec3 shadowPosition = scenePositionWC
                                + sunDirection
                                * (shadowStart + (float(i) + 0.5) * shadowStep);
                            cloudOpticalDepth += cloudDensityAt(shadowPosition)
                                               * shadowStep * 0.00045;
                        }
                        float sunlight = exp(-cloudOpticalDepth);
                        sceneColor.rgb *= mix(0.45, 1.0, sunlight);
                    }
                }
            }

            if (u_rainIntensity > 0.001) {
                vec2 rainTopHit = intersectEllipsoid(rayOrigin, rayDirection, u_cloudBase);
                vec2 groundHit = intersectEllipsoid(rayOrigin, rayDirection, 0.0);
                float rainStart = 0.0;
                float rainEnd = rainTopHit.y;
                if (cameraHeight > u_cloudBase) {
                    rainStart = max(rainTopHit.x, 0.0);
                    rainEnd = groundHit.x > rainStart ? groundHit.x : rainTopHit.y;
                }
                rainEnd = min(rainEnd, min(maxDistance, 45000.0));

                if (rainEnd > rainStart) {
                    float rainStep = (rainEnd - rainStart) / 16.0;
                    float rainTransmittance = 1.0;
                    vec3 rainInScattering = vec3(0.0);
                    vec3 rainSunDirection = normalize(czm_sunPositionWC);
                    for (int i = 0; i < 16; ++i) {
                        vec3 rainPosition = rayOrigin + rayDirection
                            * (rainStart + (float(i) + 0.5) * rainStep);
                        float rainHeight = ellipsoidHeight(rainPosition);
                        float heightFade = smoothstep(0.0, 180.0, rainHeight)
                            * (1.0 - smoothstep(u_cloudBase * 0.9,
                                               u_cloudBase,
                                               rainHeight));
                        float rainDensity = rainDensityAt(rainPosition);
                        float opticalDepth = rainDensity * heightFade * rainStep
                                           * u_rainIntensity * 0.00009;
                        float sampleTransmittance = exp(-opticalDepth);
                        float sampleOpacity = 1.0 - sampleTransmittance;
                        float sunElevation = max(
                            dot(rainSunDirection, normalize(rainPosition)),
                            0.0
                        );
                        vec3 rainSource = mix(vec3(0.28, 0.31, 0.35),
                                              czm_lightColor,
                                              0.18 + sunElevation * 0.6);
                        rainInScattering += rainTransmittance
                                          * rainSource * sampleOpacity;
                        rainTransmittance *= sampleTransmittance;
                        if (rainTransmittance < 0.01) break;
                    }
                    sceneColor.rgb = rainInScattering
                                   + sceneColor.rgb * rainTransmittance;
                }
            }

            vec2 topHit = intersectEllipsoid(rayOrigin, rayDirection, cloudTop);
            vec2 baseHit = intersectEllipsoid(rayOrigin, rayDirection, cloudBottom);
            if (topHit.y < 0.0 || maxDistance <= 0.0) {
                gl_FragColor = sceneColor;
                return;
            }

            float startDistance;
            float endDistance;
            if (cameraHeight > cloudTop) {
                startDistance = topHit.x;
                endDistance = baseHit.x > startDistance ? baseHit.x : topHit.y;
            } else if (cameraHeight < cloudBottom) {
                startDistance = baseHit.x > 0.0 ? baseHit.x : baseHit.y;
                endDistance = topHit.y;
            } else {
                startDistance = 0.0;
                endDistance = baseHit.x > 0.0 ? baseHit.x : topHit.y;
            }
            startDistance = max(startDistance, 0.0);
            endDistance = min(endDistance, maxDistance);
            if (endDistance <= startDistance) {
                gl_FragColor = sceneColor;
                return;
            }

            float stepLength = (endDistance - startDistance) / u_steps;
            float jitter = fract(
                52.9829189 * fract(
                    dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))
                )
            );
            float transmittance = 1.0;
            vec3 inScattering = vec3(0.0);

            for (int i = 0; i < 64; ++i) {
                if (float(i) >= u_steps) break;
                float distanceAlongRay = startDistance + (float(i) + jitter) * stepLength;
                vec3 samplePosition = rayOrigin + rayDirection * distanceAlongRay;
                float density = cloudDensityAt(samplePosition);
                if (density < 0.001) continue;

                float lightTransmittance = cloudLightTransmittance(
                    samplePosition,
                    sunDirection
                );
                float cosineAngle = dot(rayDirection, sunDirection);
                float phase = phaseHenyeyGreenstein(cosineAngle, 0.72);
                float localTransmittance = exp(-density * stepLength * 0.00055);
                float aerialPerspective = 1.0
                    - exp(-distanceAlongRay / 260000.0);
                float sampleOpacity = (1.0 - localTransmittance)
                    * (1.0 - aerialPerspective * 0.4);
                float sampleTransmittance = 1.0 - sampleOpacity;
                float cloudVerticalExtent = mix(1.08, 2.08, convectiveLayer);
                float altitudeRatio = clamp(
                    (ellipsoidHeight(samplePosition) - u_cloudBase)
                        / max(u_cloudThickness * cloudVerticalExtent, 1.0),
                    0.0,
                    1.0
                );
                float localSunElevation = max(
                    dot(normalize(samplePosition), sunDirection),
                    0.0
                );
                vec3 ambient = mix(vec3(0.18, 0.23, 0.34),
                                   vec3(0.46, 0.55, 0.68),
                                   altitudeRatio * 0.45 + lightTransmittance * 0.55);
                vec3 photoAmbient = mix(vec3(0.16, 0.23, 0.38),
                                        vec3(0.62, 0.71, 0.82),
                                        altitudeRatio);
                ambient = mix(ambient, photoAmbient, step(5.5, u_type));
                float cloudCore = smoothstep(0.08, 0.75, density);
                ambient *= 1.0 - cloudCore * (1.0 - lightTransmittance) * 0.3;
                vec3 sunTint = mix(vec3(1.0, 0.58, 0.34),
                                   vec3(1.0, 0.96, 0.9),
                                   smoothstep(0.02, 0.42, localSunElevation));
                vec3 sunColor = czm_lightColor * sunTint;
                float thinEdge = 1.0 - smoothstep(0.07, 0.45, density);
                float silverLining = thinEdge
                    * pow(max(cosineAngle, 0.0), 2.0)
                    * lightTransmittance * 0.18;
                vec3 directLight = sunColor
                    * (lightTransmittance * (0.12 + phase * 0.82) + silverLining);
                vec3 multipleScatter = vec3(0.14, 0.18, 0.27)
                    * (1.0 - lightTransmittance) * 0.45;
                vec3 source = ambient + directLight + multipleScatter;
                vec3 atmosphericAirlight = mix(
                    vec3(0.42, 0.49, 0.59),
                    vec3(0.74, 0.63, 0.57),
                    1.0 - smoothstep(0.02, 0.42, localSunElevation)
                );
                source = mix(
                    source,
                    atmosphericAirlight,
                    aerialPerspective * 0.35
                );

                inScattering += transmittance * source * sampleOpacity;
                transmittance *= sampleTransmittance;
                if (transmittance < 0.015) break;
            }

            gl_FragColor = vec4(inScattering + sceneColor.rgb * transmittance,
                                sceneColor.a);
        }
    `;

    function loadSettings() {
        try {
            const currentSettings = localStorage.getItem(STORAGE_KEY);
            const legacySettings = currentSettings === null
                ? (localStorage.getItem(LEGACY_STORAGE_KEY)
                    || localStorage.getItem(OLDER_STORAGE_KEY)
                    || localStorage.getItem(OLDEST_STORAGE_KEY))
                : null;
            const saved = JSON.parse(currentSettings || legacySettings || "{}");
            const loaded = { ...DEFAULTS, ...saved };
            if (currentSettings === null && legacySettings !== null) {
                loaded.quality = DEFAULTS.quality;
                loaded.rainIntensity = DEFAULTS.rainIntensity;
            }
            if (![16, 32, 48, 64].includes(Number(loaded.quality))) {
                loaded.quality = DEFAULTS.quality;
            }
            return loaded;
        } catch (error) {
            console.warn("[GeoFS Clouds] Could not load settings:", error);
            return { ...DEFAULTS };
        }
    }

    const settings = loadSettings();
    const startedAt = Date.now();
    let viewer = null;
    let scene = null;
    let stage = null;
    let nativeCloudStage = null;
    let nativeCloudStageWasEnabled = true;
    let nativeCloudStageOriginalCover;
    let nativeCloudStageHasCover = false;
    let statusElement = null;
    let panel = null;
    let activeWeatherTextureUrl = null;
    let weatherMapEnabled = false;
    let fallbackWeatherTextureUrl = null;

    function saveSettings() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
        } catch (error) {
            console.warn("[GeoFS Clouds] Could not save settings:", error);
        }
    }

    function findViewer() {
        const geofs = window.geofs;
        const candidates = [
            geofs && geofs.api && geofs.api.viewer,
            geofs && geofs.api && geofs.api.cesiumViewer,
            window.viewer
        ];
        for (const candidate of candidates) {
            if (candidate && candidate.scene && candidate.scene.postProcessStages) {
                return candidate;
            }
        }
        return null;
    }

    function getFallbackWeatherTextureUrl() {
        if (fallbackWeatherTextureUrl) return fallbackWeatherTextureUrl;
        const canvas = document.createElement("canvas");
        canvas.width = 1;
        canvas.height = 1;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("[GeoFS Clouds] Could not create fallback weather texture.");
        context.fillStyle = "#fff";
        context.fillRect(0, 0, 1, 1);
        fallbackWeatherTextureUrl = canvas.toDataURL("image/png");
        return fallbackWeatherTextureUrl;
    }

    function getWeatherCoverageTexture() {
        const weather = window.weather;
        const atmosphere = window.geofs && window.geofs.fx && window.geofs.fx.atmosphere;
        const nativeTexture = atmosphere && atmosphere.cloudsPostProcessStage
            && atmosphere.cloudsPostProcessStage.uniforms
            && atmosphere.cloudsPostProcessStage.uniforms.coverageTexture;
        const source = weather && weather.realTimeCloudTexture;
        const url = typeof source === "string" && source
            ? source
            : (typeof nativeTexture === "string" && nativeTexture ? nativeTexture : null);
        if (!url) {
            return { url: getFallbackWeatherTextureUrl(), enabled: false };
        }

        const geofs = window.geofs;
        const timestamp = geofs && geofs.utils && typeof geofs.utils.hourStamp === "function"
            ? geofs.utils.hourStamp()
            : Math.floor(Date.now() / 3600000);
        const separator = url.indexOf("?") === -1 ? "?" : "&";
        return {
            url: url + separator + "t=" + encodeURIComponent(String(timestamp)),
            enabled: true
        };
    }

    function typeValue() {
        const types = [
            "mixed",
            "cumulus",
            "stratocumulus",
            "cirrus",
            "cumulonimbus",
            "towering-cumulus",
            "photo-cumulus"
        ];
        return Math.max(0, types.indexOf(settings.cloudType));
    }

    function syncNativeCloudStage() {
        const geofs = window.geofs;
        const atmosphere = geofs && geofs.fx && geofs.fx.atmosphere;
        const current = atmosphere && atmosphere.cloudsPostProcessStage;
        if (current !== nativeCloudStage) {
            restoreNativeCloudStage();
            nativeCloudStage = current || null;
            nativeCloudStageWasEnabled = nativeCloudStage ? nativeCloudStage.enabled : true;
            const uniforms = nativeCloudStage && nativeCloudStage.uniforms;
            nativeCloudStageHasCover = !!uniforms && typeof uniforms.cloudCover === "number";
            nativeCloudStageOriginalCover = nativeCloudStageHasCover
                ? uniforms.cloudCover
                : undefined;
        }
        if (nativeCloudStage) {
            nativeCloudStage.enabled = nativeCloudStageWasEnabled;
            if (nativeCloudStageHasCover && nativeCloudStage.uniforms) {
                if (settings.enabled) {
                    const currentCover = nativeCloudStage.uniforms.cloudCover;
                    if (currentCover !== 0) nativeCloudStageOriginalCover = currentCover;
                    nativeCloudStage.uniforms.cloudCover = 0;
                } else {
                    nativeCloudStage.uniforms.cloudCover = nativeCloudStageOriginalCover;
                }
            }
        }
    }

    function restoreNativeCloudStage() {
        if (!nativeCloudStage) return;
        nativeCloudStage.enabled = nativeCloudStageWasEnabled;
        if (nativeCloudStageHasCover && nativeCloudStage.uniforms) {
            nativeCloudStage.uniforms.cloudCover = nativeCloudStageOriginalCover;
        }
    }

    function syncStatus() {
        if (!statusElement) return;
        statusElement.textContent = stage
            ? (settings.enabled ? "World-space raymarch active" : "Cloud raymarch disabled")
            : "Waiting for GeoFS Cesium scene…";
    }

    function installStage() {
        const Cesium = window.Cesium;
        const nextViewer = findViewer();
        if (!Cesium || !nextViewer) {
            syncStatus();
            return;
        }

        if (scene && scene !== nextViewer.scene && stage) {
            scene.postProcessStages.remove(stage);
            stage = null;
        }
        viewer = nextViewer;
        scene = viewer.scene;
        const weatherTexture = getWeatherCoverageTexture();
        weatherMapEnabled = weatherTexture.enabled;

        if (!stage) {
            const ellipsoidRadii = Cesium.Ellipsoid.WGS84.radii;
            activeWeatherTextureUrl = weatherTexture.url;
            stage = new Cesium.PostProcessStage({
                name: STAGE_NAME,
                fragmentShader,
                textureScale: 1.0,
                uniforms: {
                    u_weatherTexture: weatherTexture.url,
                    u_weatherMapEnabled: function () { return weatherMapEnabled ? 1.0 : 0.0; },
                    u_planetRadius: Cesium.Ellipsoid.WGS84.maximumRadius,
                    u_ellipsoidRadii: ellipsoidRadii,
                    u_cloudBase: function () { return settings.baseAltitude; },
                    u_cloudThickness: function () { return settings.layerThickness; },
                    u_coverage: function () { return settings.coverage; },
                    u_density: function () { return settings.density; },
                    u_steps: function () { return settings.quality; },
                    u_type: typeValue,
                    u_time: function () { return (Date.now() - startedAt) * 0.001; },
                    u_rainIntensity: function () { return settings.rainIntensity; },
                    u_wind: new Cesium.Cartesian3(7.0, 2.0, 1.0)
                }
            });
            scene.postProcessStages.add(stage);
        } else if (activeWeatherTextureUrl !== weatherTexture.url) {
            stage.uniforms.u_weatherTexture = weatherTexture.url;
            activeWeatherTextureUrl = weatherTexture.url;
        }

        stage.enabled = settings.enabled;
        syncNativeCloudStage();
        syncStatus();
    }

    function addSlider(parent, label, key, min, max, step, digits) {
        const row = document.createElement("label");
        Object.assign(row.style, {
            display: "grid",
            gridTemplateColumns: "1fr auto",
            gap: "4px 10px",
            margin: "9px 0",
            fontSize: "12px"
        });
        const title = document.createElement("span");
        title.textContent = label;
        const value = document.createElement("span");
        value.textContent = Number(settings[key]).toFixed(digits);
        const input = document.createElement("input");
        input.type = "range";
        input.min = String(min);
        input.max = String(max);
        input.step = String(step);
        input.value = String(settings[key]);
        input.style.gridColumn = "1 / -1";
        input.addEventListener("input", () => {
            settings[key] = Number(input.value);
            value.textContent = settings[key].toFixed(digits);
            saveSettings();
        });
        row.append(title, value, input);
        parent.appendChild(row);
    }

    function createPanel() {
        panel = document.createElement("section");
        panel.id = "geofs-raymarched-clouds-panel";
        Object.assign(panel.style, {
            position: "fixed",
            top: "64px",
            right: "12px",
            zIndex: "2147483647",
            width: "260px",
            padding: "12px",
            color: "#eef5ff",
            background: "rgba(10, 20, 32, 0.94)",
            border: "1px solid rgba(180, 215, 255, 0.45)",
            borderRadius: "8px",
            boxShadow: "0 6px 24px rgba(0,0,0,.4)",
            font: "13px/1.35 system-ui, sans-serif",
            display: "none"
        });

        const title = document.createElement("strong");
        title.textContent = "World-Space Cloud Raymarch";
        panel.appendChild(title);

        const description = document.createElement("p");
        description.textContent = "Marches camera rays through a world-anchored cloud layer and clips against scene depth.";
        Object.assign(description.style, { margin: "7px 0 10px", color: "#bdcde0", fontSize: "11px" });
        panel.appendChild(description);

        statusElement = document.createElement("div");
        Object.assign(statusElement.style, { color: "#9fc7ee", fontSize: "11px" });
        panel.appendChild(statusElement);

        const enabledLabel = document.createElement("label");
        enabledLabel.style.display = "block";
        enabledLabel.style.marginTop = "9px";
        const enabled = document.createElement("input");
        enabled.type = "checkbox";
        enabled.checked = settings.enabled;
        enabled.addEventListener("change", () => {
            settings.enabled = enabled.checked;
            saveSettings();
            installStage();
        });
        enabledLabel.append(enabled, document.createTextNode(" Enable replacement clouds"));
        panel.appendChild(enabledLabel);

        addSlider(panel, "Coverage", "coverage", 0.05, 0.98, 0.01, 2);
        addSlider(panel, "Density", "density", 0.1, 1.5, 0.01, 2);
        addSlider(panel, "Cloud base (MSL, m)", "baseAltitude", 300, 50000, 100, 0);
        addSlider(panel, "Layer thickness (m)", "layerThickness", 500, 30000, 100, 0);
        addSlider(panel, "Rain intensity", "rainIntensity", 0, 1, 0.01, 2);

        const typeLabel = document.createElement("label");
        typeLabel.textContent = "Formation ";
        const typeSelect = document.createElement("select");
        Object.assign(typeSelect.style, { marginLeft: "6px", color: "#102030" });
        [
            ["mixed", "Mixed"],
            ["cumulus", "Cumulus"],
            ["stratocumulus", "Stratocumulus"],
            ["cirrus", "Cirrus-like"],
            ["cumulonimbus", "Cumulonimbus"],
            ["towering-cumulus", "Towering cumulus"],
            ["photo-cumulus", "Photo-style cumulus"]
        ].forEach(([value, name]) => {
            const option = document.createElement("option");
            option.value = value;
            option.textContent = name;
            option.selected = settings.cloudType === value;
            typeSelect.appendChild(option);
        });
        typeSelect.addEventListener("change", () => {
            settings.cloudType = typeSelect.value;
            saveSettings();
        });
        typeLabel.appendChild(typeSelect);
        panel.appendChild(typeLabel);

        const qualityLabel = document.createElement("label");
        qualityLabel.textContent = "Ray samples ";
        const quality = document.createElement("select");
        Object.assign(quality.style, { marginLeft: "6px", color: "#102030" });
        [[16, "Fast"], [32, "Balanced"], [48, "Detailed"], [64, "High"]]
            .forEach(([value, name]) => {
            const option = document.createElement("option");
            option.value = String(value);
            option.textContent = name;
            option.selected = settings.quality === value;
            quality.appendChild(option);
        });
        quality.addEventListener("change", () => {
            settings.quality = Number(quality.value);
            saveSettings();
        });
        qualityLabel.appendChild(quality);
        panel.appendChild(qualityLabel);

        const hint = document.createElement("div");
        hint.textContent = "Alt+H toggles this panel";
        Object.assign(hint.style, { marginTop: "10px", color: "#9db4ce", fontSize: "11px" });
        panel.appendChild(hint);

        document.documentElement.appendChild(panel);
    }

    createPanel();
    syncStatus();
    window.addEventListener("keydown", (event) => {
        if (event.altKey && event.key.toLowerCase() === "h") {
            event.preventDefault();
            panel.style.display = panel.style.display === "none" ? "block" : "none";
        }
    });

    installStage();
    window.setInterval(installStage, 1500);
    window.addEventListener("pagehide", () => {
        if (scene && stage) scene.postProcessStages.remove(stage);
        restoreNativeCloudStage();
    }, { once: true });
})();
