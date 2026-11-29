package runtime_test

import (
	"context"
	"fmt"
	"os"
	"reflect"
	"testing"
	"time"

	"example.com/localstack-runtime-psm/platform/runtime"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

func TestDynamoDBConditionalUpdate(t *testing.T) {
	if os.Getenv("AWS_ENDPOINT_URL_DYNAMODB") == "" {
		t.Skip("AWS_ENDPOINT_URL_DYNAMODB is required for local DynamoDB integration tests")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	db, err := runtime.NewDynamoDBRuntime(ctx)
	if err != nil {
		t.Fatal(err)
	}
	client, err := runtime.NewDynamoDBClient(ctx)
	if err != nil {
		t.Fatal(err)
	}
	table := fmt.Sprintf("modriss-conditional-update-%d", time.Now().UnixNano())
	_, err = client.CreateTable(ctx, &dynamodb.CreateTableInput{
		TableName:   aws.String(table),
		BillingMode: types.BillingModePayPerRequest,
		AttributeDefinitions: []types.AttributeDefinition{
			{AttributeName: aws.String("pk"), AttributeType: types.ScalarAttributeTypeS},
		},
		KeySchema: []types.KeySchemaElement{
			{AttributeName: aws.String("pk"), KeyType: types.KeyTypeHash},
		},
	})
	if err != nil {
		t.Fatalf("create test table: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := client.DeleteTable(ctx, &dynamodb.DeleteTableInput{TableName: aws.String(table)}); err != nil {
			t.Errorf("delete test table: %v", err)
		}
	})
	if err := dynamodb.NewTableExistsWaiter(client).Wait(ctx, &dynamodb.DescribeTableInput{
		TableName: aws.String(table),
	}, 20*time.Second); err != nil {
		t.Fatalf("wait for test table: %v", err)
	}

	claim := func(key map[string]types.AttributeValue, owner string) error {
		return db.ConditionalUpdateItem(ctx, table, key,
			"SET #state = :claimed, #owner = :owner", "#state = :ready",
			map[string]string{"#state": "state", "#owner": "owner"},
			map[string]types.AttributeValue{
				":ready":   &types.AttributeValueMemberS{Value: "ready"},
				":claimed": &types.AttributeValueMemberS{Value: "claimed"},
				":owner":   &types.AttributeValueMemberS{Value: owner},
			},
		)
	}
	assertItem := func(t *testing.T, key, want map[string]types.AttributeValue) {
		t.Helper()
		got, err := db.GetItem(ctx, table, key, true)
		if err != nil {
			t.Fatalf("get item: %v", err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("item = %#v, want %#v", got, want)
		}
	}

	t.Run("successful update and failed retry", func(t *testing.T) {
		key := map[string]types.AttributeValue{"pk": &types.AttributeValueMemberS{Value: "single"}}
		if err := db.PutItem(ctx, table, map[string]types.AttributeValue{
			"pk": key["pk"], "state": &types.AttributeValueMemberS{Value: "ready"},
		}, ""); err != nil {
			t.Fatalf("seed item: %v", err)
		}
		if err := claim(key, "first"); err != nil {
			t.Fatalf("claim ready item: %v", err)
		}
		want := map[string]types.AttributeValue{
			"pk":    key["pk"],
			"state": &types.AttributeValueMemberS{Value: "claimed"},
			"owner": &types.AttributeValueMemberS{Value: "first"},
		}
		assertItem(t, key, want)
		if err := claim(key, "second"); !runtime.IsConditionalCheckFailed(err) {
			t.Fatalf("claim already claimed item: expected conditional check failure, got %v", err)
		}
		assertItem(t, key, want)
	})

	t.Run("one winner under contention", func(t *testing.T) {
		key := map[string]types.AttributeValue{"pk": &types.AttributeValueMemberS{Value: "contended"}}
		if err := db.PutItem(ctx, table, map[string]types.AttributeValue{
			"pk": key["pk"], "state": &types.AttributeValueMemberS{Value: "ready"},
		}, ""); err != nil {
			t.Fatalf("seed item: %v", err)
		}
		const contenders = 8
		type result struct {
			owner string
			err   error
		}
		start := make(chan struct{})
		results := make(chan result, contenders)
		for i := range contenders {
			go func() {
				owner := fmt.Sprintf("contender-%d", i)
				<-start
				results <- result{owner: owner, err: claim(key, owner)}
			}()
		}
		close(start)
		winners := 0
		var winner string
		for range contenders {
			result := <-results
			if result.err == nil {
				winners++
				winner = result.owner
			} else if !runtime.IsConditionalCheckFailed(result.err) {
				t.Errorf("%s returned an unexpected error: %v", result.owner, result.err)
			}
		}
		if winners != 1 {
			t.Fatalf("successful claims = %d, want 1", winners)
		}
		assertItem(t, key, map[string]types.AttributeValue{
			"pk":    key["pk"],
			"state": &types.AttributeValueMemberS{Value: "claimed"},
			"owner": &types.AttributeValueMemberS{Value: winner},
		})
	})

	t.Run("existing put and update", func(t *testing.T) {
		key := map[string]types.AttributeValue{"pk": &types.AttributeValueMemberS{Value: "existing"}}
		const condition = "attribute_not_exists(pk)"
		if err := db.PutItem(ctx, table, key, condition); err != nil {
			t.Fatalf("conditional put: %v", err)
		}
		if err := db.PutItem(ctx, table, key, condition); !runtime.IsConditionalCheckFailed(err) {
			t.Fatalf("duplicate put: expected conditional check failure, got %v", err)
		}
		state := &types.AttributeValueMemberS{Value: "updated"}
		if err := db.UpdateItem(ctx, table, key, "SET #state = :state", map[string]string{"#state": "state"},
			map[string]types.AttributeValue{":state": state}); err != nil {
			t.Fatalf("unconditional update: %v", err)
		}
		assertItem(t, key, map[string]types.AttributeValue{"pk": key["pk"], "state": state})
	})
}
